import sys
p='durable-dist/cloudflare.js'
s=open(p).read()
def rep(old,new,count=1):
    global s
    assert s.count(old)==count, (old, s.count(old))
    s=s.replace(old,new)
rep('import { EventEmitter } from "node:events";\nimport { DurableObject } from "cloudflare:workers";\n',
    'import { EventEmitter } from "node:events";\nimport { AsyncLocalStorage } from "node:async_hooks";\nimport { DurableObject } from "cloudflare:workers";\n')
rep('''  const { storage } = ctx;
  const db = new DurableObjectSqliteDriver(storage);''','''  const { storage } = ctx;
  // PROBE: "base" starts deliveries from any call; "alarm" only from alarm and fetch; "alarmfetch" only from alarm.
  const startMode = options.startMode ?? "base";
  const rec = globalThis.__probeRec?.(ctx.id.toString()) ?? { ev() {} };
  const als = new AsyncLocalStorage();
  const mayStart = () => startMode === "base" || als.getStore() === true;
  let lastTarget = null;
  const db = new DurableObjectSqliteDriver(storage);''')
rep('''  const writeAlarm = (at) => {
    armedAt = at;''','''  const writeAlarm = (at) => {
    armedAt = at;
    rec.ev(at === null ? "delAlarm" : "setAlarm", at === null ? null : at - Date.now(), mayStart() ? 1 : 0);
    if (at !== null) lastTarget = at;''')
rep('''  const start = () => {
    const starting = !pumping;''','''  const start = () => {
    if (!mayStart()) {
      // PROBE: inside a delivery's call, only make the alarm cover what is due.
      arm(true);
      return;
    }
    const starting = !pumping;''')
rep('''  db.onCommit = () => {
    if (arm()) start();
  };''','''  db.onCommit = () => {
    if (!mayStart()) {
      arm(true);
      return;
    }
    if (arm()) start();
  };''')
rep('''      return route.POST(request);
    },''','''      if (startMode === "alarm") return als.run(true, () => route.POST(request));
      return route.POST(request);
    },''')
rep('''    async alarm() {
      armedAt = null;''','''    async alarm() {
      rec.ev("alarmBegin", lastTarget === null ? null : Date.now() - lastTarget, pumping ? 1 : 0);
      try {
        return await als.run(true, () => this.alarmInner());
      } finally {
        rec.ev("alarmEnd");
      }
    },
    async alarmInner() {
      armedAt = null;''')
open(p,'w').write(s)
print("ok")
s=open(p).read()
def rep2(old,new):
    global s
    assert s.count(old)==1,(old,s.count(old)); s=s.replace(old,new)
rep2('const mayStart = () => startMode === "base" || als.getStore() === true;',
     'const mayStart = () => startMode === "base" || (startMode !== "once" && als.getStore() === true);')
rep2('''    async alarmInner() {
      armedAt = null;''','''    async alarmInner() {
      armedAt = null;
      if (startMode === "once") {
        // PROBE: claim and start in the handler's first turn, then return without waiting.
        try {
          await loop.tick();
          retryAt = 0;
          alarmFailures = 0;
          arm(true);
        } catch (err) {
          logger.error({ err }, "The alarm failed, and is set to run again");
          retryAt = Date.now() + 500;
          armedAt = void 0;
          await storage.setAlarm(retryAt);
        }
        return;
      }''')
open(p,'w').write(s)
print('ok2')
