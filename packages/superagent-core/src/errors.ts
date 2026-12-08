/**
 * 领域引擎错误码表，区分 missing（资源不存在）与 refused（业务规则拒绝）。
 * @author ding.shichen
 */
export const USER_ERRORS = {
  unknownTicket: ["missing", "未找到任务工单。"],
  unknownProblem: ["missing", "未找到待处理的异常评估记录。"],
  unknownTrigger: ["missing", "未找到对应的事件触发记录。"],
  unknownAssignment: ["missing", "未找到对应的任务派工记录。"],
  ticketEnded: ["refused", "该任务已结束。"],
  assignmentEnded: ["refused", "当前派工已结束，新的派工已接管该任务。"],
  evalFinished: ["refused", "评估 {eval} 已完成或已被替换，请针对最新评估做决定。"],
  notAdmissible: ["refused", "该事件未通过准入校验：{reason}"],
  notExplicit: ["refused", "当前仅允许对明确请求创建任务。"],
  ticketStopped: ["refused", "该任务已被人工停止，若需继续请作为新任务接单。"],
  mandateRevoked: ["refused", "当前策略不再支持该任务的原授权，请作为新任务接单。"],
  notRetryable: ["refused", "仅支持对受阻、失败或投递失败的进行中任务执行重试。"],
  sourceThread: ["refused", "该话题为任务起源话题，不可取消关注。"],
  followedThread: ["refused", "该话题为任务绑定的自有话题，不可取消关注。"],
  notFollowing: ["refused", "该任务并未关注此话题。"],
  questionWithResult: ["refused", "向人提问不能与就绪结果或回答同时汇报，请分开提交。"],
  askerWithoutQuestion: ["refused", "指定提问来源消息时必须同时填写具体问题。"],
  notAsker: ["refused", "提问来源必须是已触达本任务的人类消息。"],
  notAnswerable: ["refused", "回答目标必须是已触达本任务的人类消息。"],
  ackEnded: ["refused", "任务已结束，无需确认历史请求。"],
  notReached: ["refused", "该事件不属于当前任务，无权操作。"],
  handedBack: ["refused", "当前任务已交回过该消息。"],
  handedBackHere: ["refused", "该任务的执行者已将此消息作为超出范围项交回，请新开任务、挂接到其他任务或忽略。"],
  workerDecides: [
    "refused",
    "该跟进消息已直通任务 {tickets}，由对应执行者判断范围；Router 仅可直接执行 stop。"
  ],
  ackNoChannel: ["refused", "发送确认需要有效的人类来源渠道。"],
  ackNotPerson: ["refused", "仅可对人类原始消息发送确认。"],
  notReady: ["refused", "任务尚未就绪，进展应保留在内部，请等待执行者提交 ready 汇报后再向用户交付。"],
  notAttention: ["refused", "发起待人工决定通知时，问题文本必须与任务当前待确认问题完全一致。"],
  notQuestion: ["refused", "回答必须指向人类原始消息。"],
  noAnswer: ["refused", "执行者尚未针对该消息提交回答，请等待汇报或使用 sa_ticket_request_status 询问。"],
  noChannel: ["refused", "该任务或触发事件没有可用的回复渠道。"],
  answerRequiresDirectChannel: ["refused", "直接回答仅适用于带有有效回复渠道的人类消息。"],
  imTooLong: ["refused", "即时消息正文共 {count} 词，超过上限 {limit} 词，请精简为一句直接结论，勿拆成多条发送。"]
} as const satisfies Record<string, readonly ["missing" | "refused", string]>;

/** USER_ERRORS 的键，作为 UserError 的稳定错误码。 */
export type UserErrorCode = keyof typeof USER_ERRORS;

/** 面向调用方的领域错误。missing 为 true 表示资源不存在，否则为业务拒绝。 */
export class UserError extends Error {
  /** 是否为资源不存在，而非业务规则拒绝。 */
  readonly missing: boolean;
  constructor(
    /** 稳定错误码，消息模板来自 USER_ERRORS。 */
    readonly code: UserErrorCode,
    /** 填入模板 `{name}` 占位符的值。 */
    readonly values: Record<string, string> = {}
  ) {
    const [kind, template] = USER_ERRORS[code];
    super(template.replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match));
    this.name = "UserError";
    this.missing = kind === "missing";
  }
}
