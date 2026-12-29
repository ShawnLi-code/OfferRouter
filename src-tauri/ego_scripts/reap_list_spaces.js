const list = await listTaskSpaces().catch(() => []);
console.log("RESULT_JSON:" + JSON.stringify(Array.isArray(list) ? list : []));
process.exit(0);
