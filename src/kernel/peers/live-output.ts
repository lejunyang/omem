/** Live evidence may go to the requesting agent, never to the replay tape or a tool's recorded output. */
const marker = "【在线引用，打开时核对权限】";
export const liveEvidence = (text: string) => marker + "\n" + text + "\n" + marker;
export const withoutLiveEvidence = (text: string) => text.includes(marker) ? "（在线引用，请重新检索或打开引用核对原文）" : text;
