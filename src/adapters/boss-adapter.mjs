import { syncBossContactedChats } from "../ego-worker.mjs";

const STAGE_LABELS = {
  INTERVIEW: "有面试",
  EXCHANGED: "有交换",
  NOT_INTERESTED: "不感兴趣",
  NEW_GREET: "新招呼",
  CHATTING: "沟通中",
};

export function normalizeBossChatItem(ch = {}) {
  const stage = String(ch.boss_stage || "").trim();
  let mappedStatus = "DELIVERED";
  if (stage === "INTERVIEW") mappedStatus = "INTERVIEW";
  else if (stage === "NOT_INTERESTED") mappedStatus = "REJECTED";
  else if (ch.hr_replied || Number(ch.unread_count || 0) > 0) mappedStatus = "REPLIED";

  const extId = String(ch.external_id || "").trim()
    || `boss-chat::${ch.company_name || "unknown"}::${ch.recruiter_name || "HR"}`;

  return {
    platform: "boss",
    external_id: extId,
    company_name: String(ch.company_name || "").trim(),
    job_title: String(ch.job_title || "").trim(),
    salary_range: String(ch.salary_range || "").trim(),
    city: String(ch.city || "").trim(),
    recruiter_name: String(ch.recruiter_name || "").trim(),
    job_url: ch.external_id
      ? `https://www.zhipin.com/job_detail/${ch.external_id}.html`
      : "https://www.zhipin.com/web/geek/chat",
    boss_stage: stage,
    platform_stage: STAGE_LABELS[stage] || stage || "沟通中",
    mapped_status: mappedStatus,
    unread_count: Number(ch.unread_count || 0),
    hr_replied: Boolean(ch.hr_replied),
    last_msg: String(ch.last_msg || "").trim(),
    last_msg_at: String(ch.last_msg_at ?? ch.last_msg_at_raw ?? "").trim(),
    last_msg_at_raw: String(ch.last_msg_at_raw ?? ch.last_msg_at ?? "").trim(),
    list_order: Number.isFinite(Number(ch.list_order)) ? Number(ch.list_order) : null,
    last_sender: ch.hr_replied ? "HR" : "ME",
    raw_text: String(ch.raw_text || "").trim(),
    external_meta: {
      relation_type: Number(ch.relation_type || 0),
    },
  };
}

export const bossAdapter = {
  platform: "boss",
  label: "Boss直聘",
  async syncReadOnly({ profileId = "Profile 1", mode = "interactive", maxItems = 60, onLog = () => {} } = {}) {
    const res = await syncBossContactedChats({
      profileId,
      maxItems,
      handOffOnVerify: mode !== "scheduled",
      kind: mode === "scheduled" ? "PATROL" : "INTERACTIVE",
      onLog,
    });
    if (res.status === "VERIFICATION_REQUIRED") {
      return {
        status: "VERIFICATION_REQUIRED",
        message: res.message || "Boss 直聘需要登录或安全验证",
        taskSpaceId: res.taskSpaceId || null,
        url: res.url || "",
        items: [],
        nextCursor: {},
      };
    }
    const items = (res.chats || []).map(normalizeBossChatItem);
    return {
      status: "OK",
      message: `已同步 Boss ${items.length} 条会话`,
      items,
      nextCursor: { syncedAt: new Date().toISOString(), count: items.length },
    };
  },
};
