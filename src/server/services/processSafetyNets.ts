// Global last-resort safety nets for the long-running prod server.
//
// Why: prod is a bare `node` process with NO supervisor (no systemd
// Restart=, no watchdog). On Node 24 an *unhandled* promise rejection
// terminates the process by default — so one stray fire-and-forget
// rejection in the watcher / SSE / delta pipeline can take the whole
// server down. 2026-07-05 prod died exactly this way: the last log line
// was a caught ENOENT, then the process was simply gone — no stack, no
// diagnostic trail, and (bare node, no supervisor) no auto-recovery, so
// every CC hook then hit ECONNREFUSED :5180 until a manual restart.
//
// Installing listeners for these two events (a) overrides Node's fatal
// default so a single async failure can't silently kill prod, and (b)
// GUARANTEES a loud, stack-carrying log line next time, so the real
// culprit is diagnosable instead of vanishing.
//
// Tradeoff (deliberate): keeping the process alive after an
// `uncaughtException` risks running on with degraded state. For this
// single-user, watcher-driven tool we prefer availability + a loud log
// over a silent death that nothing restarts. If a supervisor / watchdog
// is later added, switch the uncaughtException arm to log-then-exit so
// the supervisor restarts a clean process.
//
// 中: prod 是无监管的裸 node。Node24 下未捕获 rejection 默认杀进程，
// 游离 async 错误会静默掀翻 prod（2026-07-05 就这么崩的，无栈、无自恢复，
// 之后每个 CC hook 都 ECONNREFUSED:5180 直到手动重启）。装这两个兜底：
// 既覆盖致命默认、又保证下次留栈可诊断。取舍：uncaught 后继续跑有状态
// 污染风险，但单用户工具优先可用性 + 留日志；将来上监管就改成 log 后
// 退出让监管重启一个干净进程。

type Loggable = (message: string, detail: unknown) => void;

export interface ProcessSafetyNetOptions {
  /** Event source; defaults to the real `process`. Injectable for tests. */
  target?: Pick<NodeJS.EventEmitter, "on">;
  /** Sink for the loud log line; defaults to console.error. Injectable. */
  log?: Loggable;
}

/**
 * Register last-resort handlers for `unhandledRejection` and
 * `uncaughtException`. Call once at boot. Handlers live for the process
 * lifetime; they log loudly and, by design, do NOT exit the process.
 */
export function installProcessSafetyNets(
  opts: ProcessSafetyNetOptions = {},
): void {
  const target = opts.target ?? process;
  const log = opts.log ?? ((m, d) => console.error(m, d));

  target.on("unhandledRejection", (reason: unknown) => {
    log(
      "[safety-net] unhandledRejection — process kept alive; this is a bug, fix the missing await/catch:",
      reason,
    );
  });

  target.on("uncaughtException", (err: unknown) => {
    log(
      "[safety-net] uncaughtException — process kept alive; state may be degraded, investigate:",
      err,
    );
  });
}
