// Operate only on an existing, uniquely identified conversation. No navigation.
async function conversation(page,args) {
  async function inspect({stage,meta,expected}) {
    const fail=status=>({status});
    const visible=e=>e.offsetHeight>0 && getComputedStyle(e).visibility!=="hidden";
    const all=(root,sel)=>[...root.querySelectorAll(sel)].filter(visible);
    const one=(root,sel)=>{const xs=all(root,sel);return xs.length===1?xs[0]:null};
    if(location.protocol!=="https:" || !meta.hosts.includes(location.host))return fail("CHECK_ORIGIN");
    const body=document.body.innerText;
    if(/安全验证|验证码|请登录|扫码登录|滑块|操作频繁|人机验证|账号异常|访问过于频繁/.test(body))return fail("VERIFICATION_REQUIRED");
    if(/次数不足|达到上限|今日已达|开通会员后|支付后/.test(body))return fail("LIMIT");
    if(all(document,"dialog,[role=dialog],.zp-dialog,.a-modal,.a-dialog,.dialog-wrap,.el-dialog,.ant-modal").length)return fail("CHECK_DIALOG");
    const boss=location.host==="www.zhipin.com";
    const automatic=e=>e.dataset?.autoGreeting==="true" || e.dataset?.messageType==="auto_greeting" ||
      !!e.querySelector(".auto-greeting,[data-auto-greeting=true]");
    if(!boss){
      const user=one(document,"header [data-user-id],.user-info[data-user-id],.user-avatar[data-user-id]");
      if(!meta.accountId || user?.dataset.userId!==meta.accountId)return fail("CHECK_ACCOUNT");
      if(meta.kind==="inbox"){
        const selectors={
          "i.zhaopin.com":".im-session-item",
          "www.zhaopin.com":".im-session-item",
          "we.51job.com":".chat-item,.session-item,.contact-item",
          "www.nowcoder.com":".message-session,.conversation-item",
          "www.liepin.com":".im-session-item,.chat-session-item",
          "c.liepin.com":".im-session-item,.chat-session-item"
        };
        const rows=all(document,(selectors[location.host]||".session-item")+",[data-conversation-id][data-session-item]");
        if(!rows.length)return fail("NOT_READY");
        const items=rows.map(row=>{
          const field=s=>row.querySelector(s)?.innerText?.trim()||"";
          const count=field(".im-session-item__badge,.unread,.badge,[data-unread]");
          return {conversationId:row.dataset.conversationId||row.dataset.sessionId||null,
            jobId:row.dataset.jobId||null,
            company:row.dataset.companyName||field(".im-session-item__company-name,.company-name,.company"),
            title:row.dataset.jobTitle||field(".im-session-item__job,.job-title,.job"),
            recruiter:field(".im-session-item__name,.recruiter-name,.name"),
            preview:field(".im-session-item__preview-text,.last-message,.preview,.msg").slice(0,300),
            automatic:automatic(row),unread:/^\d+$/.test(count)?Number(count):null};
        });
        if(items.some(i=>!i.company&&!i.recruiter&&!i.preview))return fail("CHECK_HISTORY");
        return {status:"INBOX",items};
      }
    }
    const panel=one(document,".im-main-panel,.chat-conversation,.chat-panel,.im-chat-panel,[data-chat-panel]");
    if(!panel)return fail("CHECK_TARGET");
    if(boss){
      const nav=one(document,".user-nav .nav-figure");
      const name=nav?.querySelector(".label-text")?.innerText.trim();
      const avatar=nav?.querySelector("img")?.src.match(/\/avatar\/\d+\/([a-f0-9]{32,})/i)?.[1];
      if(!name || !avatar || !/^[1-9]\d*$/.test(String(window._PAGE?.userId)))return fail("CHECK_ACCOUNT");
      const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(name+"|"+avatar));
      if(Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("")!==meta.accountId)return fail("CHECK_ACCOUNT");
      const row=one(document,".user-list li.active,.chat-user li.active,li.friend-content.active,.friend-content.selected");
      const sources=[row,row?.parentElement,row?.closest("li"),row?.querySelector(".friend-content")]
        .map(e=>e?.__vue__?._props?.source||e?.__vue__?.source).filter(Boolean);
      if(!sources.length || sources.some(v=>v.encryptJobId!==meta.jobId || v.brandName!==meta.company ||
          String(v.encryptUid||v.encryptBossId||v.uid||"")!==meta.conversationId) ||
          one(panel,".position-name")?.innerText.trim()!==meta.title)return fail("CHECK_TARGET");
    }else{
    if( panel.dataset.jobId!==meta.jobId || panel.dataset.conversationId!==meta.conversationId ||
       (panel.dataset.companyName||one(panel,".company-name,.im-chat-header__company")?.innerText.trim())!==meta.company ||
       (panel.dataset.jobTitle||one(panel,".job-title,.im-chat-header__job")?.innerText.trim())!==meta.title)return fail("CHECK_TARGET");
    }
    const list=one(panel,".chat-message .im-list,.im-main-panel__timeline-inner,.message-list,.chat-message-list,[data-message-list]");
    if(!list || panel.querySelector(".loading,.sending,.failed,.send-fail,[aria-busy=true]"))return fail("CHECK_HISTORY");
    const messages=[];
    for(const e of list.children){
      const msg=boss?e.__vue__?._props?.message:null;
      if(boss && msg?.messageType==="articles" && msg.type===4 && msg.bodyType===16 && msg.templateId===1 && msg.text==="你与该职位竞争者PK情况")continue;
      if(boss && (typeof msg?.isSelf!=="boolean" || msg.isSelf!==e.matches(".item-myself")))return fail("CHECK_HISTORY");
      const mine=e.matches(".item-myself,.message-self,[data-sender=self]")||!!e.querySelector(".im-message__bubble--me");
      const hr=boss?!msg.isSelf:e.matches(".item-other,.message-other,[data-sender=other],[data-sender=hr]");
      const id=String(e.dataset.messageId||msg?.mid||msg?.messageId||"");
      if(mine===hr || !id || messages.some(m=>m.id===id))return fail("CHECK_HISTORY");
      messages.push({id,automatic:automatic(e),sender:mine?"ME":"HR",text:msg?.text??(e.querySelector(".message-text,.im-message__bubble-inner")||e).innerText.trim(),file:e.dataset.fileName||msg?.fileName||"",image:msg?.messageType==="image"||!!e.querySelector(".message-image,[data-image]")});
    }
    if(!messages.length)return fail("CHECK_HISTORY");
    const inputsFor=kind=>[...panel.querySelectorAll("input[type=file]")].filter(e=>!e.disabled &&
      (e.accept||"").split(",").some(v=>(kind==="pdf"?["application/pdf",".pdf"]:["image/*","image/png",".png"]).includes(v.trim().toLowerCase())));
    const available=kind=>{
      const inputs=inputsFor(kind);
      return inputs.length===1 && !inputs[0].files?.length;
    };
    if(stage==="read")return {status:"READ",messages,attachmentControls:{image:available("image"),pdf:available("pdf")}};
    // Rust may serialize message keys in a different order. Preserve row order and every value.
    const unchanged=rows=>Array.isArray(expected) && rows.length===expected.length &&
      rows.every((row,i)=>expected[i] && Object.keys(row).length===Object.keys(expected[i]).length &&
        Object.keys(row).every(k=>row[k]===expected[i][k]));
    if(stage==="verify"){
      const last=messages.at(-1);
      if(messages.length!==expected.length+1 || !unchanged(messages.slice(0,-1)) || last.sender!=="ME" || last.automatic)return fail("UNKNOWN");
      return fail((meta.kind==="text"?last.text===meta.text:meta.kind==="image"?last.image && (!last.file || last.file===meta.filename):!last.image && last.file===meta.filename)?"SENT":"UNKNOWN");
    }
    if(!unchanged(messages))return fail("HISTORY_CHANGED");
    const editor=one(panel,"textarea,[contenteditable=true]");
    if(!editor)return fail("CHECK_EDITOR");
    const draft=editor.value??editor.innerText;
    if(stage==="submit"){
      const buttons=all(panel,"button,[role=button],.btn-send").filter(e=>e.innerText.trim()==="发送");
      if(draft!==meta.text || buttons.length!==1 || buttons[0].disabled || buttons[0].getAttribute("aria-disabled")==="true")return fail("CHECK_TEXT");
      buttons[0].click();return fail("SUBMITTED");
    }
    if(draft.trim() || document.querySelector("[data-offer-target]"))return fail("CHECK_DRAFT");
    let target=editor;
    if(meta.kind!=="text"){
      const inputs=inputsFor(meta.kind);
      if(inputs.length!==1 || inputs[0].files?.length || messages.some(m=>m.sender==="ME" && (meta.kind==="image"?m.image:m.file===meta.filename)))return fail("CHECK_ATTACHMENT");
      target=inputs[0];
    }else if(messages.some(m=>m.sender==="ME"&&m.text===meta.text))return fail("DUPLICATE");
    target.setAttribute("data-offer-target",meta.kind);
    return fail("READY");
  }
  const {path,expected,...meta}=args;
  const check=stage=>page.evaluate(inspect,{stage,meta,expected});
  if(meta.kind==="read" || meta.kind==="inbox")return check("read");
  const ready=await check("prepare");
  if(ready.status!=="READY")return ready;
  const selector='[data-offer-target="'+meta.kind+'"]';
  try{
    if(meta.kind==="text"){
      await page.fill(selector,meta.text);
      const submitted=await check("submit");
      if(submitted.status!=="SUBMITTED")return submitted;
    }else{
      await page.setInputFiles(selector,[path]);
    }
    await page.waitForTimeout(1800);
    return await check("verify");
  }finally{await page.evaluate(()=>document.querySelector("[data-offer-target]")?.removeAttribute("data-offer-target"))}
}
const task=await useTaskSpace(__ARGS__.space);
try {
  const pages=await task.pages();
  const result=pages.length===1?await conversation(pages[0],__ARGS__):{status:"CHECK_SPACE"};
  console.log("RESULT_JSON:"+JSON.stringify(result));
} finally {await task.handOff()}
