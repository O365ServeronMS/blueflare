// Test-only, loaded with --import: timers run 25 times as fast, so that two minutes of watchdog rounds take
// five seconds. The clock (performance.now) is untouched.
const SPEED = 25;
for (const name of ["setTimeout", "setInterval"]) {
  const real = globalThis[name];
  globalThis[name] = (callback, ms, ...args) => real(callback, ms / SPEED, ...args);
}
