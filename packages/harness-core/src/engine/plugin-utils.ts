import type { McpServerConfig, PluginConfig } from "@tracking-harness/protocol";

function listsDiffer(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return true;
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return true;
  for (const item of setA) {
    if (!setB.has(item)) return true;
  }
  return false;
}

/**
 * 当插件配置发生新增、删除、启停或成员调整时，联动同步关联 Skills（`disabledSkillIds`）
 * 与关联 MCP 连接器（`mcpServers[].enabled`）的生效状态。
 * 若同一 Skill 或 MCP 同时属于多个已启用插件，则只要任一关联插件仍启用即保持激活。
 *
 * @author ding.shichen
 */
export function syncSettingsForPluginTransition(
  prevPlugins: readonly PluginConfig[],
  nextPlugins: readonly PluginConfig[],
  currentMcpServers: readonly McpServerConfig[],
  currentDisabledSkillIds: readonly string[]
): {
  mcpServers: McpServerConfig[];
  disabledSkillIds: string[];
  changedMcpOrSkills: boolean;
} {
  const prevById = new Map(prevPlugins.map((p) => [p.id, p]));
  const nextById = new Map(nextPlugins.map((p) => [p.id, p]));

  const activePluginSkills = new Set<string>();
  const activePluginMcpIds = new Set<string>();
  for (const pl of nextPlugins) {
    if (!pl.enabled) continue;
    for (const sk of pl.skills) activePluginSkills.add(sk);
    for (const mid of pl.mcpServerIds) activePluginMcpIds.add(mid);
  }

  const toActivateSkills = new Set<string>();
  const toActivateMcpIds = new Set<string>();
  const toDeactivateSkills = new Set<string>();
  const toDeactivateMcpIds = new Set<string>();

  for (const nextP of nextPlugins) {
    const prevP = prevById.get(nextP.id);
    if (!prevP) {
      if (nextP.enabled) {
        for (const sk of nextP.skills) toActivateSkills.add(sk);
        for (const mid of nextP.mcpServerIds) toActivateMcpIds.add(mid);
      } else {
        for (const sk of nextP.skills) toDeactivateSkills.add(sk);
        for (const mid of nextP.mcpServerIds) toDeactivateMcpIds.add(mid);
      }
      continue;
    }

    if (!prevP.enabled && nextP.enabled) {
      for (const sk of nextP.skills) toActivateSkills.add(sk);
      for (const mid of nextP.mcpServerIds) toActivateMcpIds.add(mid);
      continue;
    }

    if (prevP.enabled && !nextP.enabled) {
      for (const sk of [...prevP.skills, ...nextP.skills]) toDeactivateSkills.add(sk);
      for (const mid of [...prevP.mcpServerIds, ...nextP.mcpServerIds]) {
        toDeactivateMcpIds.add(mid);
      }
      continue;
    }

    if (prevP.enabled && nextP.enabled) {
      const prevSkills = new Set(prevP.skills);
      const nextSkills = new Set(nextP.skills);
      for (const sk of nextSkills) {
        if (!prevSkills.has(sk)) toActivateSkills.add(sk);
      }
      for (const sk of prevSkills) {
        if (!nextSkills.has(sk)) toDeactivateSkills.add(sk);
      }

      const prevMcps = new Set(prevP.mcpServerIds);
      const nextMcps = new Set(nextP.mcpServerIds);
      for (const mid of nextMcps) {
        if (!prevMcps.has(mid)) toActivateMcpIds.add(mid);
      }
      for (const mid of prevMcps) {
        if (!nextMcps.has(mid)) toDeactivateMcpIds.add(mid);
      }
    }
  }

  for (const prevP of prevPlugins) {
    if (!nextById.has(prevP.id) && prevP.enabled) {
      for (const sk of prevP.skills) toDeactivateSkills.add(sk);
      for (const mid of prevP.mcpServerIds) toDeactivateMcpIds.add(mid);
    }
  }

  // 保护仍被其他已启用插件声明共享的 Skill 或 MCP
  for (const sk of activePluginSkills) {
    toDeactivateSkills.delete(sk);
  }
  for (const mid of activePluginMcpIds) {
    toDeactivateMcpIds.delete(mid);
  }

  const nextDisabledSet = new Set(currentDisabledSkillIds);
  for (const sk of toDeactivateSkills) {
    nextDisabledSet.add(sk);
  }
  for (const sk of toActivateSkills) {
    nextDisabledSet.delete(sk);
  }
  const nextDisabledSkillIds = Array.from(nextDisabledSet);

  let mcpEnabledChanged = false;
  const nextMcpServers = currentMcpServers.map((srv) => {
    if (toActivateMcpIds.has(srv.id) && !srv.enabled) {
      mcpEnabledChanged = true;
      return { ...srv, enabled: true };
    }
    if (toDeactivateMcpIds.has(srv.id) && srv.enabled) {
      mcpEnabledChanged = true;
      return { ...srv, enabled: false };
    }
    return srv;
  });

  const skillsChanged = listsDiffer(currentDisabledSkillIds, nextDisabledSkillIds);
  return {
    mcpServers: nextMcpServers,
    disabledSkillIds: nextDisabledSkillIds,
    changedMcpOrSkills: mcpEnabledChanged || skillsChanged
  };
}
