const sid = Number(__ARGS__.taskSpaceId || 0);
if (sid) {
  await finishSpace(sid).catch(() => {});
}
console.log("RESULT_JSON:" + JSON.stringify({ ok: true, taskSpaceId: sid }));
