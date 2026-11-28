import type { Message } from "@grammyjs/types";
import type { App } from "@slack/bolt";
import { describe, expect, it } from "vitest";
import { normalizeWebhookMessage } from "../../extensions/bluebubbles/src/monitor-normalize.js";
import { resolveMSTeamsGroupToolPolicy } from "../../extensions/msteams/src/policy.js";
import { buildTemplateSenderContext } from "../auto-reply/reply/agent-runner-utils.js";
import type { TemplateContext } from "../auto-reply/templating.js";
import {
  resolveBlueBubblesGroupToolPolicy,
  resolveDiscordGroupToolPolicy,
  resolveSlackGroupToolPolicy,
} from "../channels/plugins/group-mentions.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveDiscordSenderIdentity } from "../discord/monitor/sender-identity.js";
import type { RuntimeEnv } from "../runtime.js";
import type { ResolvedSlackAccount } from "../slack/accounts.js";
import { createSlackMonitorContext } from "../slack/monitor/context.js";
import { prepareSlackMessage } from "../slack/monitor/message-handler/prepare.js";
import type { SlackMessageEvent } from "../slack/types.js";
import { buildSenderName } from "../telegram/bot/helpers.js";
import { createOpenClawCodingTools } from "./pi-tools.js";

const OWNER_ID = "123456789";
const ATTACKER_ID = "999000111";
const GROUP_DENY = { deny: ["exec", "read", "write"] };
const OWNER_GRANT = { alsoAllow: ["exec"] };

function toolNames(params: {
  config: OpenClawConfig;
  messageProvider: string;
  groupId: string;
  groupChannel?: string;
  groupSpace?: string;
  senderId?: string;
  senderName?: string;
  senderUsername?: string;
  senderE164?: string;
  sessionKey?: string;
}): string[] {
  const tools = createOpenClawCodingTools({
    config: params.config,
    messageProvider: params.messageProvider,
    groupId: params.groupId,
    groupChannel: params.groupChannel,
    groupSpace: params.groupSpace,
    senderId: params.senderId,
    senderName: params.senderName,
    senderUsername: params.senderUsername,
    senderE164: params.senderE164,
    sessionKey: params.sessionKey ?? `agent:main:${params.messageProvider}:group:${params.groupId}`,
    workspaceDir: "/tmp/openclaw-sender-name-spoof",
    agentDir: "/tmp/openclaw-sender-name-spoof-agent",
  });
  return tools.map((tool) => tool.name);
}

function expectRestricted(names: string[]) {
  expect(names).not.toContain("exec");
  expect(names).not.toContain("write");
}

function expectOwnerTools(names: string[]) {
  expect(names).toContain("exec");
  expect(names).toContain("write");
}

describe("per-sender group tool policy display-name spoof", () => {
  const telegramCfg: OpenClawConfig = {
    channels: {
      telegram: {
        groups: {
          "*": { tools: { deny: ["exec"] } },
          "-1001234567890": {
            tools: GROUP_DENY,
            toolsBySender: {
              [OWNER_ID]: OWNER_GRANT,
            },
          },
        },
      },
    },
  };

  function telegramSender(firstName: string, senderId = ATTACKER_ID) {
    const senderName = buildSenderName({
      from: { id: Number(senderId), first_name: firstName, is_bot: false },
    } as Message);
    return buildTemplateSenderContext({
      Provider: "telegram",
      SenderName: senderName,
      SenderId: senderId,
    } as TemplateContext);
  }

  it("does not grant the owner's exec tools when a Telegram first name equals the owner id", () => {
    const attacker = telegramSender(OWNER_ID);
    expect(attacker.senderId).toBe(ATTACKER_ID);
    expect(attacker.senderName).toBe(OWNER_ID);

    const names = toolNames({
      config: telegramCfg,
      messageProvider: "telegram",
      groupId: "-1001234567890",
      ...attacker,
    });
    expectRestricted(names);

    const padded = telegramSender(`  @${OWNER_ID}  `);
    expectRestricted(
      toolNames({
        config: telegramCfg,
        messageProvider: "telegram",
        groupId: "-1001234567890",
        ...padded,
      }),
    );
  });

  it("still grants the owner by Telegram user id and keeps an unrelated member restricted", () => {
    expectOwnerTools(
      toolNames({
        config: telegramCfg,
        messageProvider: "telegram",
        groupId: "-1001234567890",
        ...telegramSender("Ada Lovelace", OWNER_ID),
      }),
    );
    expectRestricted(
      toolNames({
        config: telegramCfg,
        messageProvider: "telegram",
        groupId: "-1001234567890",
        ...telegramSender("Mallory"),
      }),
    );
  });

  it("matches a Telegram username key but not a display name copied from that username", () => {
    const cfg: OpenClawConfig = {
      channels: {
        telegram: {
          groups: {
            "-1001234567890": {
              tools: GROUP_DENY,
              toolsBySender: {
                ownerhandle: OWNER_GRANT,
              },
            },
          },
        },
      },
    };
    expectOwnerTools(
      toolNames({
        config: cfg,
        messageProvider: "telegram",
        groupId: "-1001234567890",
        senderId: OWNER_ID,
        senderUsername: "OwnerHandle",
        senderName: "Ada",
      }),
    );
    expectRestricted(
      toolNames({
        config: cfg,
        messageProvider: "telegram",
        groupId: "-1001234567890",
        ...telegramSender("ownerhandle"),
        senderUsername: "mallory",
      }),
    );
  });

  it("does not let a display name match the wildcard group's per-sender grant", () => {
    const cfg: OpenClawConfig = {
      channels: {
        telegram: {
          groups: {
            "*": {
              tools: GROUP_DENY,
              toolsBySender: {
                [OWNER_ID]: OWNER_GRANT,
              },
            },
          },
        },
      },
    };
    expectRestricted(
      toolNames({
        config: cfg,
        messageProvider: "telegram",
        groupId: "-100999",
        ...telegramSender(OWNER_ID),
      }),
    );
    expectOwnerTools(
      toolNames({
        config: cfg,
        messageProvider: "telegram",
        groupId: "-100999",
        senderId: OWNER_ID,
        senderName: "Ada",
      }),
    );
  });

  it("does not grant owner tools when a WhatsApp push name equals the owner phone", () => {
    const ownerPhone = "+15555550123";
    const attackerPhone = "+15555550999";
    const cfg: OpenClawConfig = {
      channels: {
        whatsapp: {
          groups: {
            "120363000000000000@g.us": {
              tools: GROUP_DENY,
              toolsBySender: {
                [ownerPhone]: OWNER_GRANT,
              },
            },
          },
        },
      },
    };
    const pushName = ownerPhone;
    const senderName = pushName ?? undefined;
    expectRestricted(
      toolNames({
        config: cfg,
        messageProvider: "whatsapp",
        groupId: "120363000000000000@g.us",
        senderId: `${attackerPhone}@s.whatsapp.net`,
        senderE164: attackerPhone,
        senderName,
      }),
    );
    expectOwnerTools(
      toolNames({
        config: cfg,
        messageProvider: "whatsapp",
        groupId: "120363000000000000@g.us",
        senderId: `${ownerPhone}@s.whatsapp.net`,
        senderE164: ownerPhone,
        senderName: "Ada",
      }),
    );
  });

  it("does not grant owner tools when a Slack display name equals the owner user id", async () => {
    const ownerSlackId = "U0OWNER01";
    const attackerSlackId = "UATTACK01";
    const channelId = "C_ALERTS";
    const cfg: OpenClawConfig = {
      channels: {
        slack: {
          groupPolicy: "open",
          channels: {
            [channelId]: {
              requireMention: true,
              tools: GROUP_DENY,
              toolsBySender: {
                [ownerSlackId]: OWNER_GRANT,
              },
            },
          },
        },
      },
    };
    const prepared = await prepareSlackInbound({
      cfg,
      userId: attackerSlackId,
      displayName: ownerSlackId,
      channelId,
    });
    expect(prepared.SenderId).toBe(attackerSlackId);
    expect(prepared.SenderName).toBe(ownerSlackId);
    expectRestricted(
      toolNames({
        config: cfg,
        messageProvider: "slack",
        groupId: channelId,
        senderId: prepared.SenderId,
        senderName: prepared.SenderName,
      }),
    );

    const owner = await prepareSlackInbound({
      cfg,
      userId: ownerSlackId,
      displayName: "Ada Lovelace",
      channelId,
    });
    expectOwnerTools(
      toolNames({
        config: cfg,
        messageProvider: "slack",
        groupId: channelId,
        senderId: owner.SenderId,
        senderName: owner.SenderName,
      }),
    );
  });

  it("does not grant owner tools when a Discord nickname or global name equals the owner id", () => {
    const guildId = "guild-1";
    const channelId = "chan-1";
    const cfg: OpenClawConfig = {
      channels: {
        discord: {
          guilds: {
            [guildId]: {
              channels: {
                [channelId]: {
                  tools: GROUP_DENY,
                  toolsBySender: {
                    [OWNER_ID]: OWNER_GRANT,
                  },
                },
              },
            },
          },
        },
      },
    };
    const nickname = discordGroupSenderName({
      username: "mallory",
      globalName: "Mallory Person",
      nickname: OWNER_ID,
    });
    expectRestricted(
      toolNames({
        config: cfg,
        messageProvider: "discord",
        groupId: channelId,
        groupChannel: "#general",
        groupSpace: guildId,
        senderId: ATTACKER_ID,
        senderName: nickname,
        senderUsername: "mallory",
      }),
    );
    const globalName = discordGroupSenderName({
      username: "mallory",
      globalName: OWNER_ID,
    });
    expectRestricted(
      toolNames({
        config: cfg,
        messageProvider: "discord",
        groupId: channelId,
        groupSpace: guildId,
        senderId: ATTACKER_ID,
        senderName: globalName,
        senderUsername: "mallory",
      }),
    );
    expectOwnerTools(
      toolNames({
        config: cfg,
        messageProvider: "discord",
        groupId: channelId,
        groupSpace: guildId,
        senderId: OWNER_ID,
        senderName: "Ada",
        senderUsername: "ada",
      }),
    );
  });

  it("does not grant guild-level Discord tools when a nickname equals the owner id", () => {
    const cfg: OpenClawConfig = {
      channels: {
        discord: {
          guilds: {
            "guild-1": {
              tools: GROUP_DENY,
              toolsBySender: {
                [OWNER_ID]: OWNER_GRANT,
              },
            },
          },
        },
      },
    };
    expect(
      resolveDiscordGroupToolPolicy({
        cfg,
        groupId: "chan-9",
        groupSpace: "guild-1",
        senderId: OWNER_ID,
        senderName: "Ada",
      }),
    ).toEqual(OWNER_GRANT);
    expect(
      resolveDiscordGroupToolPolicy({
        cfg,
        groupId: "chan-9",
        groupSpace: "guild-1",
        senderId: ATTACKER_ID,
        senderName: OWNER_ID,
        senderUsername: "mallory",
      }),
    ).toEqual(GROUP_DENY);
  });

  it("does not grant owner tools when a PluralKit display name equals the owner id", () => {
    const identity = resolveDiscordSenderIdentity({
      author: { id: ATTACKER_ID, username: "mallory" } as never,
      pluralkitInfo: {
        id: "msg-1",
        member: { id: "pk-member-1", display_name: OWNER_ID, name: "Mallory" },
        system: { id: "sys-1", name: "System" },
      },
    });
    expect(identity.isPluralKit).toBe(true);
    expect(identity.id).toBe("pk-member-1");
    expect(identity.name).toBe(OWNER_ID);

    const cfg: OpenClawConfig = {
      channels: {
        discord: {
          guilds: {
            "guild-1": {
              channels: {
                "chan-1": {
                  tools: GROUP_DENY,
                  toolsBySender: {
                    [OWNER_ID]: OWNER_GRANT,
                  },
                },
              },
            },
          },
        },
      },
    };
    const senderName = identity.isPluralKit
      ? (identity.name ?? "mallory")
      : discordGroupSenderName({ username: "mallory" });
    expectRestricted(
      toolNames({
        config: cfg,
        messageProvider: "discord",
        groupId: "chan-1",
        groupSpace: "guild-1",
        senderId: identity.id,
        senderName,
        senderUsername: "mallory",
      }),
    );
  });

  it.each([
    {
      provider: "imessage",
      groupId: "chat-1",
      ownerKey: OWNER_ID,
      config: {
        channels: {
          imessage: {
            groups: {
              "chat-1": {
                tools: GROUP_DENY,
                toolsBySender: { [OWNER_ID]: OWNER_GRANT },
              },
            },
          },
        },
      } as OpenClawConfig,
    },
    {
      provider: "googlechat",
      groupId: "spaces/AAA",
      ownerKey: OWNER_ID,
      config: {
        channels: {
          googlechat: {
            groups: {
              "spaces/AAA": {
                tools: GROUP_DENY,
                toolsBySender: { [OWNER_ID]: OWNER_GRANT },
              },
            },
          },
        },
      } as OpenClawConfig,
    },
    {
      provider: "irc",
      groupId: "#ops",
      ownerKey: "owner!ident@host.example",
      config: {
        channels: {
          irc: {
            groups: {
              "#ops": {
                tools: GROUP_DENY,
                toolsBySender: { "owner!ident@host.example": OWNER_GRANT },
              },
            },
          },
        },
      } as OpenClawConfig,
    },
    {
      provider: "bluebubbles",
      groupId: "chat-guid-1",
      ownerKey: OWNER_ID,
      config: {
        channels: {
          bluebubbles: {
            groups: {
              "chat-guid-1": {
                tools: GROUP_DENY,
                toolsBySender: { [OWNER_ID]: OWNER_GRANT },
              },
            },
          },
        },
      } as OpenClawConfig,
    },
  ])(
    "does not let a $provider display name satisfy toolsBySender",
    ({ provider, groupId, ownerKey, config }) => {
      const attackerId = provider === "irc" ? "mallory!u@attacker.example" : ATTACKER_ID;
      expectOwnerTools(
        toolNames({
          config,
          messageProvider: provider,
          groupId,
          senderId: ownerKey,
          senderName: "Ada",
        }),
      );
      expectRestricted(
        toolNames({
          config,
          messageProvider: provider,
          groupId,
          senderId: attackerId,
          senderName: ownerKey,
        }),
      );
    },
  );

  it("does not apply a Slack sender override from the display name alone", () => {
    const cfg = {
      channels: {
        slack: {
          channels: {
            C_ALERTS: {
              tools: GROUP_DENY,
              toolsBySender: { U0OWNER01: OWNER_GRANT },
            },
          },
        },
      },
    } as OpenClawConfig;
    expect(
      resolveSlackGroupToolPolicy({
        cfg,
        groupId: "C_ALERTS",
        senderId: "UATTACK01",
        senderName: "U0OWNER01",
      }),
    ).toEqual(GROUP_DENY);
  });

  it("does not apply a BlueBubbles sender override from the contact display name", () => {
    const normalized = normalizeWebhookMessage({
      data: {
        text: "hello",
        guid: "msg-1",
        handle: { address: "+15555550999", displayName: OWNER_ID },
        isGroup: true,
        chatGuid: "iMessage;+;chat-guid-1",
      },
    });
    expect(normalized?.senderId).toBe("+15555550999");
    expect(normalized?.senderName).toBe(OWNER_ID);

    const cfg = {
      channels: {
        bluebubbles: {
          groups: {
            "chat-guid-1": {
              tools: GROUP_DENY,
              toolsBySender: { [OWNER_ID]: OWNER_GRANT },
            },
          },
        },
      },
    } as OpenClawConfig;
    expect(
      resolveBlueBubblesGroupToolPolicy({
        cfg,
        groupId: "chat-guid-1",
        senderId: normalized?.senderId,
        senderName: normalized?.senderName,
      }),
    ).toEqual(GROUP_DENY);
    expect(
      resolveBlueBubblesGroupToolPolicy({
        cfg,
        groupId: "chat-guid-1",
        senderId: OWNER_ID,
        senderName: "Ada",
      }),
    ).toEqual(OWNER_GRANT);
  });

  it("does not apply a Teams channel sender override from the activity display name", () => {
    const channelCfg = {
      channels: {
        msteams: {
          teams: {
            team1: {
              tools: GROUP_DENY,
              channels: {
                conv1: {
                  tools: GROUP_DENY,
                  toolsBySender: { [OWNER_ID]: OWNER_GRANT },
                },
              },
            },
          },
        },
      },
    } as OpenClawConfig;
    expect(
      resolveMSTeamsGroupToolPolicy({
        cfg: channelCfg,
        groupSpace: "team1",
        groupId: "conv1",
        senderId: OWNER_ID,
        senderName: "Mallory",
      }),
    ).toEqual(OWNER_GRANT);
    expect(
      resolveMSTeamsGroupToolPolicy({
        cfg: channelCfg,
        groupSpace: "team1",
        groupId: "conv1",
        senderId: ATTACKER_ID,
        senderName: OWNER_ID,
      }),
    ).toEqual(GROUP_DENY);
  });

  it("does not apply a Teams team sender override from the activity display name", () => {
    const teamCfg = {
      channels: {
        msteams: {
          teams: {
            team1: {
              tools: GROUP_DENY,
              toolsBySender: { [OWNER_ID]: OWNER_GRANT },
              channels: {
                conv1: {},
              },
            },
          },
        },
      },
    } as OpenClawConfig;
    expect(
      resolveMSTeamsGroupToolPolicy({
        cfg: teamCfg,
        groupSpace: "team1",
        groupId: "conv1",
        senderId: ATTACKER_ID,
        senderName: OWNER_ID,
      }),
    ).toEqual(GROUP_DENY);
  });
});

function discordGroupSenderName(params: {
  username: string;
  globalName?: string;
  nickname?: string;
}): string {
  return params.nickname ?? params.globalName ?? params.username;
}

async function prepareSlackInbound(params: {
  cfg: OpenClawConfig;
  userId: string;
  displayName: string;
  channelId: string;
}) {
  const ctx = createSlackMonitorContext({
    cfg: params.cfg,
    accountId: "default",
    botToken: "xoxb-test",
    app: {
      client: {
        users: {
          info: async () => ({
            user: { profile: { display_name: params.displayName } },
          }),
        },
        conversations: {
          info: async () => ({
            channel: { name: "alerts", is_channel: true },
          }),
        },
      },
    } as App,
    runtime: {} as RuntimeEnv,
    botUserId: "B1",
    teamId: "T1",
    apiAppId: "A1",
    historyLimit: 0,
    sessionScope: "per-sender",
    mainKey: "main",
    dmEnabled: true,
    dmPolicy: "open",
    allowFrom: [],
    groupDmEnabled: true,
    groupDmChannels: [],
    defaultRequireMention: true,
    groupPolicy: "open",
    useAccessGroups: false,
    reactionMode: "off",
    reactionAllowlist: [],
    replyToMode: "off",
    threadHistoryScope: "thread",
    threadInheritParent: false,
    slashCommand: {
      enabled: false,
      name: "openclaw",
      sessionPrefix: "slack:slash",
      ephemeral: true,
    },
    textLimit: 4000,
    ackReactionScope: "off",
    mediaMaxBytes: 1024,
    removeAckAfterReply: false,
  });
  const account: ResolvedSlackAccount = {
    accountId: "default",
    enabled: true,
    botTokenSource: "config",
    appTokenSource: "config",
    config: params.cfg.channels?.slack ?? {},
  };
  const message = {
    channel: params.channelId,
    channel_type: "channel",
    user: params.userId,
    text: "<@B1> hello",
    ts: "1.000",
  } as SlackMessageEvent;
  const prepared = await prepareSlackMessage({
    ctx,
    account,
    message,
    opts: { source: "message" },
  });
  expect(prepared?.ctxPayload.SenderName).toBeTruthy();
  return {
    SenderId: prepared?.ctxPayload.SenderId,
    SenderName: prepared?.ctxPayload.SenderName,
  };
}
