const randDelay = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const profileId = __ARGS__.profileId || "Profile 1";
const targetMeta = {
  externalId: String(__ARGS__.externalId || ""),
  companyName: String(__ARGS__.companyName || ""),
  jobTitle: String(__ARGS__.jobTitle || ""),
};
const replyText = String(__ARGS__.replyText || "").trim();
const hasImage = Boolean(__ARGS__.hasImage);
const normalizedImagePath = String(__ARGS__.normalizedImagePath || "");
const expectedMessages = __ARGS__.expectedMessages;
const hasExpectedSnapshot = expectedMessages !== undefined && expectedMessages !== null;
const receiptLine = s => /^(已读|送达|已送达|未读|等待对方确认|发送失败)$/.test(s);
const normalizeChatText = raw => String(raw || "").replace(/\r\n?/g, "\n").split("\n")
  .map(s => s.trim()).filter(s => s && !receiptLine(s)).join("\n");
const snapshotKey = msgs => {
  if (!Array.isArray(msgs) || !msgs.length) return "";
  const seen = new Set();
  const out = [];
  for (const m of msgs) {
    if (!m || typeof m !== "object") return "";
    const id = String(m.id || "").trim();
    const sender = String(m.sender || "").trim().toUpperCase();
    const kind = String(m.kind || "").trim();
    const text = normalizeChatText(m.snapshotText ?? m.text ?? "");
    const file = String(m.file || "").trim();
    if (!id || seen.has(id) || !["ME", "HR", "SYSTEM"].includes(sender) || !kind || !text) return "";
    seen.add(id);
    out.push(JSON.stringify([id, sender, kind, text, file]));
  }
  return JSON.stringify(out);
};
const expectedSnapshotKey = hasExpectedSnapshot ? snapshotKey(expectedMessages) : "";

const task = await taskSpace("boss-reply-" + Date.now(), { profileId });
let handedOff = false;
try {
  const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
  await page.goto("https://www.zhipin.com/web/geek/chat", { waitUntil: "domcontentloaded", timeout: 25000 });
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(randDelay(2000, 2800));

  const verify = await page.evaluate(() => {
    const body = (document.body?.innerText || "").slice(0, 600);
    return /verify-slider|security-check|\/security(?:\/|$)|\/web\/user/i.test(location.pathname)
      || /请完成安全验证|拖动滑块|点击按钮进行验证|访问异常|账号异常|扫码登录/.test(body);
  });
  if (verify) {
    handedOff = true;
    const url = await page.url().catch(() => "");
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "VERIFICATION_REQUIRED",
      taskSpaceId: task.spaceId,
      url,
      message: "发送回复需要登录或安全验证，请在 Ego 完成后重试",
    }));
    process.exit(0);
  }

  // Keep lookup and every subsequent check in the same browser-side function.
  const inspectThread = ({meta, peer, confirmImage}) => {
    if (location.origin !== "https://www.zhipin.com" || !meta.externalId || !meta.companyName || !meta.jobTitle) return null;
    const sources = row => [...new Set([row, row.parentElement, row.closest("li"), row.querySelector(".friend-content")])]
      .flatMap(node => [node?.__vue__?._props?.source, node?.__vue__?.source]).filter(Boolean);
    const matches = v => v.encryptJobId === meta.externalId && v.brandName === meta.companyName;
    const peerOf = v => String(v.encryptUid || v.encryptBossId || v.uid || "").trim();
    const consistent = (values, id) => id && values.length && values.every(v => matches(v) && peerOf(v) === id);

    const rows = [...document.querySelectorAll(".user-list .friend-content")];
    const candidates = rows.map((row,index) => ({index, values:sources(row)}))
      .filter(({values}) => values.some(matches));
    if (candidates.length !== 1) return null;
    const {index, values} = candidates[0];
    const id = peerOf(values[0]);
    if (!consistent(values, id)) return null;
    if (!peer) return {index, peer:id};

    const active = document.querySelectorAll(".user-list li.active,.chat-user li.active,li.friend-content.active,.friend-content.selected");
    const lists = document.querySelectorAll(".chat-conversation .chat-message .im-list");
    if (id !== peer || active.length !== 1 || !consistent(sources(active[0]), peer) ||
        document.querySelector(".chat-conversation .position-name")?.innerText.trim() !== meta.jobTitle ||
        lists.length !== 1 || lists[0].querySelector(".sending,.failed,.send-fail") ||
        /安全验证|验证码|滑块|操作频繁|达到上限/.test(document.body.innerText)) return null;
    const dialogs = [...document.querySelectorAll(".dialog-wrap,.boss-popup__wrapper,[role=dialog]")].filter(e => e.offsetHeight);
    if (confirmImage) {
      if (dialogs.length !== 1 || !dialogs[0].querySelector("[data-ego-confirm-reply-img='1']") ||
          !dialogs[0].querySelector("img[src^='blob:'],img[src^='data:image/']")) return null;
    } else if (dialogs.length) return null;
    return [...lists[0].children].flatMap(el=>{
      const m=el.__vue__?._props?.message || el.__vue__?.message || {};
      if (m.messageType==="articles" && m.text==="你与该职位竞争者PK情况") return [];
      const raw=(el.innerText||"").trim();
      const self=el.classList.contains("item-myself");
      const id=String(el.dataset?.messageId || m.mid || m.messageId || "").trim();
      const system=typeof el.matches==="function" && el.matches(".item-system");
      const sender=system?"SYSTEM":(typeof m.isSelf==="boolean" && m.isSelf===self ? (m.isSelf?"ME":"HR") : "UNKNOWN");
      const file=String(el.dataset?.fileName || m.fileName || m.body?.fileName || "").trim();
      const image=m.messageType==="image" || !!el.querySelector?.(".message-image,.message-image-content img,.message-image img,img.message-image,.image-content img");
      const composite=[...new Set([m.text,m.body?.title,file,raw].filter(s=>typeof s==="string" && s.trim()))].join("\n");
      const fullText=composite || raw || "[未解析消息]";
      const kind=/想要.*简历|请求.*简历|索要.*简历|请发.*简历|发.*简历.*[吗么？?]/.test(fullText) && sender!=="ME" ? "resume_request":
        file || /附件简历|\.pdf\b/i.test(fullText) ? "resume":image ? "image":
        el.querySelector?.(".message-card,.message-card-wrap") ? "card" : "text";
      return [{id,self,image,text:m?.text??raw,sender,kind,file,snapshotText:fullText}];
    });
  };
  const picked = await page.evaluate(inspectThread, {meta:targetMeta});
  const pickIdx = picked?.index ?? -1;

  if (pickIdx < 0) {
    await task.finish({ keep: [] });
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "NOT_FOUND",
      textSent: false,
      imageSent: false,
      message: "未在当前账号聊天列表找到该会话，请核对是否选对了账号。",
    }));
    process.exit(0);
  }

  await page.click(".user-list .friend-content >> nth=" + pickIdx, { label: "open chat thread for reply" });
  await page.waitForTimeout(randDelay(1400, 2000));

  const snapshot = (confirmImage = false) => page.evaluate(inspectThread, {meta:targetMeta, peer:picked.peer, confirmImage});
  let textSent = false;
  let imageSent = false;
  let imageBlockedReason = "";
  const stopHistory = async reason => {
    await task.finish({ keep: [] });
    console.log("RESULT_JSON:" + JSON.stringify({
      status: "CHECK_HISTORY", textSent: false, imageSent, reason,
      message: "聊天记录已变化或不完整，请重新同步会话后再发送",
    }));
    process.exit(0);
  };
  let history = await snapshot();
  if (!history) {
    if (hasExpectedSnapshot) await stopHistory("LIVE_INCOMPLETE");
    handedOff = true;
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({status:"CHECK_TARGET",textSent:false,imageSent:false}));
    process.exit(0);
  }
  if (history.some(m => replyText && m.self && m.text === replyText)) {
    handedOff = true;
    await task.handOff();
    console.log("RESULT_JSON:" + JSON.stringify({status:"CHECK_TARGET",textSent:false,imageSent:false}));
    process.exit(0);
  }
  if (hasExpectedSnapshot) {
    const liveKey = snapshotKey(history);
    if (!expectedSnapshotKey || !liveKey || liveKey !== expectedSnapshotKey) {
      await stopHistory(!expectedSnapshotKey ? "EXPECTED_INCOMPLETE" : !liveKey ? "LIVE_INCOMPLETE" : "HISTORY_CHANGED");
    }
  }
  const unchanged = async (confirmImage = false) => JSON.stringify(await snapshot(confirmImage)) === JSON.stringify(history);
  const stopUnknown=async(reason="")=>{handedOff=true;await task.handOff();console.log("RESULT_JSON:"+JSON.stringify({status:"UNKNOWN",textSent:false,imageSent,taskSpaceId:task.spaceId,...(reason?{reason,message:"聊天记录已变化，请重新同步会话后再发送"}:{})}));process.exit(0)};
  const requireUnchanged = async (confirmImage = false) => {
    if (await unchanged(confirmImage)) return;
    if (hasExpectedSnapshot) {
      if (!imageSent && !textSent) await stopHistory("HISTORY_CHANGED");
      await stopUnknown("HISTORY_CHANGED");
    }
    await stopUnknown();
  };
  const inputSelector = "div.chat-input[contenteditable='true'], textarea.input-area, .chat-conversation [contenteditable='true']";
  const hasInput = await page.waitForSelector(inputSelector, { state: "visible", timeout: 6000 }).then(() => true).catch(() => false);

  if(!history?.length || (hasImage && history.some(m=>m.self&&m.image)))await stopUnknown();
  if (hasImage) {
    const imgBtnState = await page.evaluate(() => {
      const wrap = document.querySelector(".btn-sendimg, [aria-label='发送图片']");
      const inp = wrap?.querySelector("input[type='file']")
        || [...document.querySelectorAll(".chat-conversation input[type='file'], .chat-im input[type='file']")].find((i) => /image\/gif|image\/png/i.test(i.accept || ""));
      if (!inp) return { found: false, reason: "当前聊天框未找到发图控件" };
      const cls = [wrap?.className || "", wrap?.parentElement?.className || ""].join(" ");
      const tip = (wrap?.innerText || wrap?.getAttribute("title") || "").trim();
      const disabled = Boolean(inp.disabled || (/unable|disable/i.test(cls) && /回复后/.test(tip)) || /回复后/.test(tip));
      if (disabled) return { found: true, enabled: false, reason: tip || "Boss 限制对方回复后才可发图" };
      inp.setAttribute("data-ego-reply-img", "1");
      return { found: true, enabled: true };
    });

    if (imgBtnState.found && imgBtnState.enabled) {
      await requireUnchanged();
      await page.setInputFiles("input[data-ego-reply-img='1']", [normalizedImagePath]);
      await page.waitForTimeout(1600);
      const afterSet = await page.evaluate(() => {
        const toastTxt = [...document.querySelectorAll(".toast, [class*='toast'], .boss-popup__content, .dialog-wrap")]
          .filter((el) => getComputedStyle(el).display !== "none" && el.offsetHeight > 5)
          .map((el) => (el.innerText || "").trim())
          .join(" ");
        if (/回复后.*发送|暂不支持|频繁/.test(toastTxt)) return { blocked: true, reason: toastTxt.slice(0, 80) };
        const wraps = [...document.querySelectorAll(".dialog-wrap, .boss-popup__wrapper")].filter((el) => {
          const s = getComputedStyle(el);
          return s.display !== "none" && s.visibility !== "hidden" && el.offsetHeight > 40;
        });
        if(wraps.length && (wraps.length!==1 || !wraps[0].querySelector("img[src^='blob:'],img[src^='data:image/']")))return {blocked:true,reason:"CHECK_DIALOG"};
        for (const w of wraps) {
          const btn = [...w.querySelectorAll("button, .btn, span.btn, a.btn")].find((b) =>
            /^(?:发送|确认发送)$/.test((b.innerText || "").trim())
          );
          if (btn) {
            btn.setAttribute("data-ego-confirm-reply-img", "1");
            return { blocked: false, needConfirm: true };
          }
        }
        return { blocked: false, needConfirm: false };
      });
      if (afterSet.blocked) {
        imageBlockedReason = afterSet.reason;
      } else {
        if (afterSet.needConfirm) {
          await requireUnchanged(true);
          await page.click("[data-ego-confirm-reply-img='1'] >> nth=0", { label: "confirm send reply image" }).catch(() => {});
        }
        await page.waitForTimeout(1600);
        const now=await snapshot();
        if(!now || now.length!==history.length+1 || JSON.stringify(now.slice(0,-1))!==JSON.stringify(history) || !now.at(-1).self || !now.at(-1).image)await stopUnknown();
        history=now;
        imageSent = true;
      }
    } else {
      imageBlockedReason = imgBtnState.reason || "暂不可直接发图";
    }
  }

  if(hasImage && !imageSent)await stopUnknown();
  if (hasInput && replyText) {
    await page.click(inputSelector, { label: "focus reply input" });
    await page.waitForTimeout(400);
    await requireUnchanged();
    await page.fill(inputSelector, replyText).catch(async () => {
      await requireUnchanged();
      await page.keyboard.paste(replyText);
    });
    await page.waitForTimeout(randDelay(650, 1100));
    const hasReplySendBtn = await page.evaluate(() => {
      document.querySelectorAll("[data-ego-reply-send]").forEach((el) => el.removeAttribute("data-ego-reply-send"));
      const btn = document.querySelector(".chat-conversation button.btn-send, button.btn-send, .btn-send");
      if (!btn) return false;
      btn.setAttribute("data-ego-reply-send", "1");
      return true;
    }).catch(() => false);
    await requireUnchanged();
    if (hasReplySendBtn) {
      await page.click("[data-ego-reply-send='1']", { label: "click send reply" });
    } else {
      await page.press(inputSelector, "Enter");
    }
    await page.waitForTimeout(randDelay(1200, 1900));
    textSent = await page.evaluate(text=>{
      const last=document.querySelector(".chat-conversation .chat-message .im-list")?.lastElementChild;
      return !!last?.classList.contains("item-myself") && !last.querySelector(".sending,.failed,.send-fail") &&
        (last.__vue__?._props?.message?.text??last.innerText.trim())===text;
    },replyText);
    const after=await snapshot();
    if(!after || after.length!==history.length+1 || JSON.stringify(after.slice(0,-1))!==JSON.stringify(history))await stopUnknown();
    if(!textSent){await task.handOff();console.log("RESULT_JSON:"+JSON.stringify({status:"UNKNOWN",textSent:false,imageSent}));process.exit(0)}

  }

  await task.finish({ keep: [] });
  const msg = textSent && imageSent
    ? "✅ 已按「图片先发 + 文字后发」发出高清图片简历与回复！"
    : textSent
      ? `${imageBlockedReason ? "✅ 已发送回复（图片未发出：" + imageBlockedReason + "）" : "✅ 已成功发送跟进回复！"}`
      : imageSent
        ? "✅ 已发出高清图片简历！"
        : "⚠️ 未能找到输入框发送，请在 Ego 中查看会话。";
  console.log("RESULT_JSON:" + JSON.stringify({
    status: (textSent || imageSent) ? "SENT" : "FAILED",
    textSent,
    imageSent,
    imageBlockedReason,
    message: msg,
  }));
} finally {
  if (!handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
