// 受理、建单和收尾的卡片重启以后也要答得了：模块装载时就登记回答的处理（src/app/module-code.ts）。
import "../engine/acceptance.ts";
import "./accept.ts";
import "./begin.ts";
import "./finish.ts";
import "./tickets.ts";
