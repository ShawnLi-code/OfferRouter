async function readBossThread(page, target, deadline) {
  const incomplete = reason => ({messages:[], contextComplete:false, truncated:true, reason});
  if (!target.external_id) return incomplete("CHECK_TARGET");
  const peer = await page.evaluate(t => {
    const hits = new Map();
    for (const el of document.querySelectorAll(".user-list .friend-content,.chat-user .friend-content,li.friend-content,.geek-item,[class*='friend-item']")) {
      const row = el.closest("li") || el;
      const vue = row.__vue__ || el.__vue__ || {};
      const v = vue._props?.source || vue.source || vue.friend || vue.data || {};
      const id = String(v.encryptUid || v.encryptBossId || v.uid || "");
      if (v.encryptJobId === t.external_id && id && (!t.peer || id === t.peer)) hits.set(row,{el,id});
    }
    if (hits.size !== 1) return "";
    const [{el,id}] = hits.values();
    el.click();
    return id;
  }, target);
  if (!peer) return incomplete("CHECK_TARGET");
  let previous;
  for (let i=0; i<10 && Date.now()<deadline; i++) {
    await page.waitForTimeout(i ? 450 : 850);
    const result = await page.evaluate(({target,peer}) => {
      const all = sel => [...document.querySelectorAll(sel)].filter(e=>e.offsetHeight>0);
      const rows = all(".user-list li.active,.chat-user li.active,li.friend-content.active,.friend-content.selected");
      const panels = all(".im-main-panel,.chat-conversation,.chat-panel,.im-chat-panel,[data-chat-panel]");
      if (rows.length!==1 || panels.length!==1) return null;
      const panel=panels[0], row=rows[0];
      const sources=[row,row.querySelector(".friend-content"),row.parentElement]
        .map(e=>e?.__vue__?._props?.source || e?.__vue__?.source).filter(Boolean);
      if (!sources.length || sources.some(v=>v.encryptJobId!==target.external_id ||
          String(v.encryptUid||v.encryptBossId||v.uid||"")!==peer)) return null;
      const title=panel.querySelector(".position-name")?.innerText.trim();
      if (target.job_title && title!==target.job_title) return null;
      const list=panel.querySelector(".chat-message .im-list,.im-main-panel__timeline-inner,.message-list,.chat-message-list,[data-message-list]");
      if (!list || panel.querySelector(".loading,[aria-busy=true]")) return null;
      const messages=[], seen=new Set();
      let uncertain=!!panel.querySelector(".sending,.failed,.send-fail");
      for (const e of list.children) {
        const m=e.__vue__?._props?.message || e.__vue__?.message || {};
        if (m.messageType==="articles" && m.text==="你与该职位竞争者PK情况") continue;
        const id=String(e.dataset.messageId || m.mid || m.messageId || "");
        const system=e.matches(".item-system");
        const sender=system?"SYSTEM":typeof m.isSelf==="boolean" && m.isSelf===e.matches(".item-myself") ? (m.isSelf?"ME":"HR"):"UNKNOWN";
        const file=e.dataset.fileName || m.fileName || m.body?.fileName || "";
        const raw=(e.innerText||"").trim();
        const receipt=raw.split(/\n/).map(s=>s.trim()).find(s=>/^(已读|送达|已送达|未读|等待对方确认|发送失败)$/.test(s)) || "";
        const imageUrl=e.querySelector(".message-image img,img.message-image,.image-content img")?.src || "";
        const text=[...new Set([m.text,m.body?.title,file,raw].filter(s=>typeof s==="string" && s.trim()))].join("\n");
        const kind=/想要.*简历|请求.*简历|索要.*简历|请发.*简历|发.*简历.*[吗么？?]/.test(text) && sender!=="ME" ? "resume_request":
          file || /附件简历|\.pdf\b/i.test(text) ? "resume":imageUrl || m.messageType==="image" ? "image":e.querySelector(".message-card,.message-card-wrap")?"card":"text";
        if (!id || seen.has(id) || sender==="UNKNOWN" || !text || kind==="image") uncertain=true;
        seen.add(id);
        messages.push({id,peer,sender,text:text||"[未解析消息]",kind,file,receipt,time:String(m.time||m.timestamp||""),...(imageUrl?{imageUrl}:{})});
      }
      const hrCount=messages.filter(m=>m.sender==="HR" || m.kind==="resume_request").length;
      if (hrCount<target.unread_count) uncertain=true;
      const start=(list.dataset.historyComplete==="true" || list.__vue__?.hasMore===false ||
        !!panel.querySelector("[data-history-start=true],.no-more-message")) &&
        !panel.querySelector(".load-more,.virtual-list,[data-virtualized=true]");
      if (!start) {
        const scroll=list.closest(".chat-message") || list.parentElement;
        if (scroll) scroll.scrollTop=0;
      }
      const input=panel.querySelector(".btn-sendimg input[type=file],[aria-label='发送图片'] input[type=file]");
      return {messages,contextComplete:start && !uncertain && messages.length>0,
        reason:!start?"HISTORY_START_UNKNOWN":uncertain?"UNRESOLVED_MESSAGE":"",
        canSendImage:!!input && !input.disabled && !input.closest(".disabled,.unable")};
    },{target,peer});
    if (!result) { previous=null; continue; }
    const key=JSON.stringify(result.messages);
    if (key===previous && result.messages.length && (result.contextComplete || i>=3)) {
      return {...result,truncated:!result.contextComplete};
    }
    previous=key;
  }
  return incomplete("UNSTABLE_HISTORY");
}
