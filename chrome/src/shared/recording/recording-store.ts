import { stepOrder, type RecordedRequest, type RecordedStep, type RecordingSession, type RecordingVersion } from "./recording";

// 录制存扩展自己的 IndexedDB（同「选择」记下的内容）：一次录制可能有上千个请求和几十张截图，chrome.storage 放不下。
// 后台写，侧栏读（同一个扩展源）。service worker 随时可能被回收，所以每个事件都直接写进库，
// 内存里只缓存当前录制的元信息，醒来时从这里读回。同一时间只有一次录制。

const DB_NAME = "omem-record";
const DB_VERSION = 2;
const SESSION = "session";
const STEPS = "steps";
const REQUESTS = "requests";
const IMAGES = "images";
const SESSION_KEY = "current";

let opening: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SESSION)) db.createObjectStore(SESSION);
      if (!db.objectStoreNames.contains(STEPS)) db.createObjectStore(STEPS, { keyPath: "id" });
      if (!db.objectStoreNames.contains(REQUESTS)) db.createObjectStore(REQUESTS, { keyPath: "id" });
      const requests = request.transaction!.objectStore(REQUESTS);
      if (!requests.indexNames.contains("at")) requests.createIndex("at", "at");
      if (!db.objectStoreNames.contains(IMAGES)) db.createObjectStore(IMAGES, { keyPath: "key" });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        opening = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      opening = null;
      reject(request.error);
    };
  });
  return opening;
}

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function store(name: string, mode: IDBTransactionMode = "readonly"): Promise<IDBObjectStore> {
  return (await openDb()).transaction(name, mode).objectStore(name);
}

export async function getSession(): Promise<RecordingSession | null> {
  return ((await done((await store(SESSION)).get(SESSION_KEY))) as RecordingSession | undefined) ?? null;
}

/** 以同一个事务看录制和步骤，避免在后台延迟推送变更的 300 毫秒内发出已删除的步骤。 */
export async function matchesRecording(expected: RecordingVersion): Promise<boolean> {
  const tx = (await openDb()).transaction([SESSION, STEPS]);
  const [current, ids] = await Promise.all([
    done<RecordingSession | undefined>(tx.objectStore(SESSION).get(SESSION_KEY)),
    done(tx.objectStore(STEPS).getAllKeys())
  ]);
  return current?.id === expected.id && current.status === "stopped" && current.stoppedAt === expected.stoppedAt &&
    current.goal === expected.goal && ids.length === expected.stepIds.length && ids.every((id, i) => id === expected.stepIds[i]);
}

/** 只取 Blob 的长度，预览分段时不把所有截图读成 base64。 */
export async function recordingImageSizes(): Promise<Map<string, number>> {
  const rows = await done<Array<{ key: string; blob: Blob }>>((await store(IMAGES)).getAll());
  return new Map(rows.map(row => [row.key, row.blob.size]));
}

export async function putSession(session: RecordingSession): Promise<void> {
  await done((await store(SESSION, "readwrite")).put(session, SESSION_KEY));
}

/** 回执和录制一起清空。单独存键，接着录时后台更新 current 不会抹掉上传进度。 */
export async function segmentReceipt(key: string): Promise<string | null> {
  const value = await done((await store(SESSION)).get(`saved:${key}`));
  return typeof value === "string" && value ? value : null;
}

/** 等待上传时可能已经放弃或开始另一段录制，不把旧回执留到下一次。 */
export async function rememberSegment(sessionId: string, key: string, recordingId: string): Promise<void> {
  const sessions = await store(SESSION, "readwrite");
  const current = await done<RecordingSession | undefined>(sessions.get(SESSION_KEY));
  if (current?.id !== sessionId) return;
  await done(sessions.put(recordingId, `saved:${key}`));
}

export async function putStep(step: RecordedStep): Promise<void> {
  await done((await store(STEPS, "readwrite")).put(step));
}

/** 删掉一步和它的截图。 */
export async function deleteStep(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STEPS, IMAGES], "readwrite");
  tx.objectStore(STEPS).delete(id);
  tx.objectStore(IMAGES).delete(id);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listSteps(): Promise<RecordedStep[]> {
  const steps = (await done((await store(STEPS)).getAll())) as RecordedStep[];
  return steps.sort(stepOrder);
}

/** 请求和计数在同一事务提交，worker 被回收后侧边栏计数仍与正文一致。 */
export async function putRequest(request: RecordedRequest, session: RecordingSession): Promise<void> {
  const tx = (await openDb()).transaction([REQUESTS, SESSION], "readwrite");
  tx.objectStore(REQUESTS).put(request);
  tx.objectStore(SESSION).put(session, SESSION_KEY);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

export async function listRequests(): Promise<RecordedRequest[]> {
  return (await done((await store(REQUESTS)).getAll())) as RecordedRequest[];
}

/** 步骤和截图在同一事务更新。先删就跳过截图，后删就连图一起清掉，不能等写完图再单独写回旧步骤。 */
export async function putStepImage(key: string, blob: Blob, signal: AbortSignal): Promise<RecordedStep | null> {
  const db = await openDb();
  if (signal.aborted) return null;
  const tx = db.transaction([STEPS, IMAGES], "readwrite");
  const steps = tx.objectStore(STEPS);
  const request = steps.get(key);
  return new Promise((resolve, reject) => {
    let updated: RecordedStep | null = null;
    request.onsuccess = () => {
      const step = request.result as RecordedStep | undefined;
      if (!step || signal.aborted) return;
      updated = { ...step, screenshot: key };
      tx.objectStore(IMAGES).put({ key, blob });
      steps.put(updated);
    };
    tx.oncomplete = () => resolve(updated);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getImage(key: string): Promise<Blob | null> {
  return (((await done((await store(IMAGES)).get(key))) as { blob: Blob } | undefined) ?? null)?.blob ?? null;
}

/** 上传成功或放弃后清空。 */
export async function clearRecording(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([SESSION, STEPS, REQUESTS, IMAGES], "readwrite");
  for (const name of [SESSION, STEPS, REQUESTS, IMAGES]) tx.objectStore(name).clear();
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** worker 醒来只读索引中最近的有限条，避免扫描整段录制。 */
export async function recentRequests(limit: number): Promise<RecordedRequest[]> {
  const requests = await store(REQUESTS);
  return new Promise((resolve, reject) => {
    const records: RecordedRequest[] = [];
    const cursor = requests.index("at").openCursor(null, "prev");
    cursor.onsuccess = () => {
      if (!cursor.result || records.length >= limit) return resolve(records.reverse());
      records.push(cursor.result.value as RecordedRequest);
      cursor.result.continue();
    };
    cursor.onerror = () => reject(cursor.error);
  });
}
