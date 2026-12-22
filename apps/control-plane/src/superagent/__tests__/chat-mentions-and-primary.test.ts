import { describe, expect, it, vi } from "vitest";
import type { ControlPlaneDatabase } from "../../db/client.js";
import type { ChatSessionRow } from "../../chat/types.js";
import { buildChatTriggersForMessage } from "../sources/chat-source.js";

/**
 * Issue #676 control-plane superagent 信源回归测试：
 * 验证群聊中文顿号 `@` 分隔（如 "@张三、@李四 请看"）不会导致 mentions 为空进而误判 isGroupOpen=true。
 * @author ding.shichen
 */
describe("Issue #676 control-plane chat-source mention boundary", () => {
  const groupSession: ChatSessionRow = {
    id: "sess_group_676",
    org_id: "org_1",
    owner_user_id: "usr_1",
    title: "研发群",
    kind: "group",
    bot_id: null,
    last_message_preview: null,
    created_at: "2026-12-22T09:00:00.000Z",
    updated_at: "2026-12-22T09:00:00.000Z"
  };

  function createMockDb(): ControlPlaneDatabase {
    return {
      query: vi.fn(async () => ({
        rows: [
          { id: "usr_1", participant_type: "user", name: "张三" },
          { id: "usr_2", participant_type: "user", name: "李四" },
          { id: "bot_1", participant_type: "bot", name: "值班助手" }
        ]
      }))
    } as unknown as ControlPlaneDatabase;
  }

  it("does not misclassify '@张三、@李四 请看' as group open message for bots", async () => {
    const triggers = await buildChatTriggersForMessage({
      db: createMockDb(),
      session: groupSession,
      messageId: "msg_676_1",
      threadRootId: "msg_676_1",
      sender: { userId: "usr_3", displayName: "王五" },
      content: "@张三、@李四 请看下这个问题",
      attachments: [],
      timestamp: "2026-12-22T09:00:00.000Z"
    });

    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.botId).toBe("bot_1");
    expect(triggers[0]!.trigger.addressed).toBeUndefined();
  });

  it("recognizes bot mention when separated by Chinese enumeration comma", async () => {
    const triggers = await buildChatTriggersForMessage({
      db: createMockDb(),
      session: groupSession,
      messageId: "msg_676_2",
      threadRootId: "msg_676_2",
      sender: { userId: "usr_3", displayName: "王五" },
      content: "@张三、@值班助手 请看下这个问题",
      attachments: [],
      timestamp: "2026-12-22T09:01:00.000Z"
    });

    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.trigger.addressed).toBe("mention");
  });
});
