import type { Command } from "commander";
import type { App } from "../../../../core/app.ts";

export function doubaoCommands(program: Command, open: () => App) {
  const doubao = program.command("doubao").description("豆包 OpenAPI 作为模型后端：检查哪个飞书应用有权限、以本人身份授权");
  doubao
    .command("status")
    .description("各飞书应用的豆包权限与本机授权状态")
    .action(async () => {
      const app = open();
      const { doubaoStatus } = await import("../doubao.ts");
      const s = await doubaoStatus(app.home, app.config);
      for (const a of s.apps) {
        const state = a.authorized ? "已授权，可用" : a.missing.length ? `缺权限：${a.missing.join("、")}` : "有权限，未授权（omem doubao auth）";
        console.log(`${a.authorized ? "✓" : "·"} ${a.name ?? a.appId}（${a.appId}）${state}${a.error ? `  ${a.error}` : ""}`);
        if (a.optional.length) console.log(`  还没开通的可选权限（选模型、项目、附件、会话列表要用）：${a.optional.join("、")}`);
        if (a.applyLink) console.log(`  在开发者后台一次申请（开通后发布新版本，再 omem doubao auth 重新授权）：${a.applyLink}`);
      }
      if (s.larkCliApp) console.log(`· lark-cli 的应用（${s.larkCliApp.appId}）：${s.larkCliApp.note}`);
      if (!s.apps.length) console.log("omem 还没有绑定带 App Secret 的飞书应用：omem setup → 渠道 → 飞书机器人");
    });
  doubao
    .command("auth")
    .description("经飞书机器人应用拿本人的用户令牌，让豆包 OpenAPI 以本人身份跑（设备码：在飞书里打开链接确认）")
    .option("--app <appId>", "经哪个机器人应用授权（默认 omem 的主机器人；只影响本人自己的令牌）")
    .action(async (o) => {
      const app = open();
      const { authorizeDoubao, checkDoubaoApp, doubaoApps } = await import("../doubao.ts");
      const apps = await doubaoApps(app.home, app.config);
      const target = o.app ? apps.find((a) => a.appId === o.app) : apps[0];
      if (!target) return console.log(o.app ? `omem 没有应用 ${o.app} 的 App Secret` : "omem 还没有绑定带 App Secret 的飞书应用：omem setup → 渠道 → 飞书机器人");
      const before = await checkDoubaoApp(app.home, target);
      if (before.missing.length) console.log(`提醒：应用 ${target.name ?? target.appId} 在开发者后台还没开通 ${before.missing.join("、")}，授权后也可能用不了`);
      else if (before.optional.length) console.log(`提醒：应用 ${target.name ?? target.appId} 还没开通 ${before.optional.join("、")}，这次授权不申请它们，选模型、项目或读会话列表会用不了`);
      if (before.applyLink) console.log(`在开发者后台一次申请：${before.applyLink}（开通并发布新版本后再授权）`);
      await authorizeDoubao(app.home, target, (url, code) => console.log(`在飞书里打开并确认（授权码 ${code}）：\n${url}`));
      const after = await checkDoubaoApp(app.home, target);
      console.log(after.authorized ? `✓ 已授权，豆包可用（后端 id：doubao）` : `授权已保存，但豆包接口还不能用：${after.error ?? "未知原因"}`);
    });
  doubao
    .command("send-test")
    .description("经豆包以本人身份给自己发一条测试私聊，再读私聊核对（只给自己发；“有人找你”和 /ai 选“经豆包发送”前先试）")
    .action(async () => {
      const app = open();
      const { doubaoSender } = await import("../send-points.ts");
      const sender = doubaoSender();
      if (!sender) {
        console.log("经豆包发送需要飞书模块：飞书模块关着（设置 modules.disabled 里有 lark），没法试发");
        process.exitCode = 1;
        return;
      }
      const r = await sender.selfTest(app);
      console.log(`${r.ok ? "✓" : "✗"} ${r.line}`);
      if (r.raw) console.log(`豆包的回答：${r.raw}`);
      console.log(`豆包会话 ${r.sessionId ?? "（没有建起来）"}${r.sessionId ? "：已删除，或记进待清理（失败会稍后重试）" : ""}`);
      process.exitCode = r.ok ? 0 : 1;
    });
}
