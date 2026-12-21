import { startKettuUsageReporter } from "./usage-reporter.mjs";

const INSTANCE = Symbol.for("magpie.kettu.usage-reporter.v1");

export default async function KettuUsageReporter() {
  if (!globalThis[INSTANCE]) {
    const stop = startKettuUsageReporter();
    globalThis[INSTANCE] = stop;
    process.once("exit", () => {
      try {
        stop();
      } catch {}
    });
  }
  return {};
}
