"use client";

import { useCallback, useEffect, useState } from "react";
import type {
  AgentDTO,
  AmbientAgentDTO,
  CodexModelDiscoveryDTO,
  KnowledgeStatusDTO,
  ModelDiscoveryDTO,
  PluginsReportDTO,
  StorageReportDTO,
  ToolInventoryDTO,
} from "@/lib/apiTypes";
import { actionFailureMessage, jsonRequest } from "@/lib/jsonRequest";

export function useSectionData() {
  // The registry, and the definitions this app did not write. Both are needed
  // for one row: the picker offers the first, and the sentence beside it has to
  // declare the second, because `--agents` merges with what the CLI finds on
  // disk rather than replacing it and `--agent` resolves against the merged
  // set — so the registry is a part of what is in play and never the whole of
  // it, whichever of them a run is started as.
  const [agents, setAgents] = useState<AgentDTO[]>([]);
  const [ambientAgents, setAmbientAgents] = useState<AmbientAgentDTO[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  // What the append-only stores currently hold. Its own read because it walks
  // directories, and its own failure state because a missing figure must read
  // as "not measured" rather than as a store with nothing in it.
  const [storage, setStorage] = useState<StorageReportDTO | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  // Plugins are not part of the settings form: they are switched on one at a
  // time against their own route, so nothing here goes through `patch()` and
  // Save never touches them. See `PluginDTO` for why that separation exists.
  const [plugins, setPlugins] = useState<PluginsReportDTO | null>(null);
  const [pluginsError, setPluginsError] = useState<string | null>(null);
  const [pluginBusy, setPluginBusy] = useState<string | null>(null);
  // The vault scan, on its own read for `storage`'s reason: it walks a
  // directory tree, and a figure that could not be measured has to read as
  // absent rather than as zero.
  // A reading rather than a setting: nothing on this page writes it, so it goes
  // through its own route and Save never touches it.
  const [tools, setTools] = useState<ToolInventoryDTO | null>(null);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [knowledge, setKnowledge] = useState<KnowledgeStatusDTO | null>(null);
  const [knowledgeError, setKnowledgeError] = useState<string | null>(null);
  // The vault skill is a switch of the plugins' kind rather than a settings
  // field: its own row on its own route, saved as it is pressed. Its error is
  // separate from `knowledgeError` because they are two different failures —
  // one is a vault that could not be read, the other a switch that was refused.
  const [skillBusy, setSkillBusy] = useState(false);
  const [skillError, setSkillError] = useState<string | null>(null);

  /** The id being typed into the model list's Add box, before it is a row. */
  const [modelDraft, setModelDraft] = useState("");
  // What model discovery last did. A reading on its own route rather than a
  // setting: nothing on this form writes it, and Save never touches it.
  const [discovery, setDiscovery] = useState<ModelDiscoveryDTO | null>(null);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [discoveryBusy, setDiscoveryBusy] = useState(false);
  // The Codex list's twins of the three above and of `modelDraft`.
  const [codexModelDraft, setCodexModelDraft] = useState("");
  const [codexDiscovery, setCodexDiscovery] = useState<CodexModelDiscoveryDTO | null>(null);
  const [codexDiscoveryError, setCodexDiscoveryError] = useState<string | null>(null);
  const [codexDiscoveryBusy, setCodexDiscoveryBusy] = useState(false);

  const loadPlugins = useCallback(async () => {
    const res = await jsonRequest<PluginsReportDTO>("/api/plugins");
    if (!res.ok) {
      setPluginsError(actionFailureMessage(res, "The plugin list could not be read."));
      return;
    }
    setPluginsError(null);
    setPlugins(res.data);
  }, []);

  useEffect(() => {
    void loadPlugins();
  }, [loadPlugins]);

  const togglePlugin = useCallback(
    async (dir: string, enabled: boolean) => {
      setPluginBusy(dir);
      const res = await jsonRequest<PluginsReportDTO>("/api/plugins", {
        method: "POST",
        body: { path: dir, enabled },
      });
      setPluginBusy(null);
      if (!res.ok) {
        // The refusal names the directory, so it is shown rather than folded
        // into a generic failure: "outside a workspace mount" and "no
        // plugin.json" are two different things for the operator to fix.
        setPluginsError(
          actionFailureMessage(res, `${enabled ? "Enabling" : "Disabling"} the plugin failed.`),
        );
        return;
      }
      setPluginsError(null);
      // Answered with the whole list rather than the one row, so a second tab's
      // change shows up here on the next press instead of being overwritten.
      setPlugins(res.data);
    },
    [],
  );

  /**
   * Read once and never polled.
   *
   * A poll here would be polling for an event that cannot happen: both boot-time
   * installers run before the server is `exec`ed, so nothing can install a tool
   * while this page is open, and the one half that does move — how often a
   * command has been invoked — sits behind a sixty-second cache a poll would
   * mostly re-serve. The stack requests on the same answer can arrive while it
   * is open, and are still not polled: the run that asked is parked and spends
   * nothing until somebody answers, and its own page already polls the request.
   * A Decline re-reads.
   */
  const loadTools = useCallback(async () => {
    const res = await jsonRequest<ToolInventoryDTO>("/api/tools");
    if (!res.ok) {
      setToolsError(actionFailureMessage(res, "The tool inventory could not be read."));
      return;
    }
    setToolsError(null);
    setTools(res.data);
  }, []);

  useEffect(() => {
    void loadTools();
  }, [loadTools]);

  const loadKnowledge = useCallback(async () => {
    const res = await jsonRequest<KnowledgeStatusDTO>("/api/knowledge/status");
    if (!res.ok) {
      setKnowledgeError(actionFailureMessage(res, "The knowledge base could not be read."));
      return;
    }
    setKnowledgeError(null);
    setKnowledge(res.data);
  }, []);

  useEffect(() => {
    void loadKnowledge();
  }, [loadKnowledge]);

  const loadDiscovery = useCallback(async () => {
    const res = await jsonRequest<ModelDiscoveryDTO>("/api/models/discovery");
    if (!res.ok) {
      setDiscoveryError(actionFailureMessage(res, "Model discovery's status could not be read."));
      return;
    }
    setDiscoveryError(null);
    setDiscovery(res.data);
  }, []);

  useEffect(() => {
    void loadDiscovery();
  }, [loadDiscovery]);

  const loadCodexDiscovery = useCallback(async () => {
    const res = await jsonRequest<CodexModelDiscoveryDTO>("/api/models/codex-discovery");
    if (!res.ok) {
      setCodexDiscoveryError(
        actionFailureMessage(res, "Codex model discovery's status could not be read."),
      );
      return;
    }
    setCodexDiscoveryError(null);
    setCodexDiscovery(res.data);
  }, []);

  useEffect(() => {
    void loadCodexDiscovery();
  }, [loadCodexDiscovery]);

  const toggleSkill = useCallback(async (enabled: boolean) => {
    setSkillBusy(true);
    const res = await jsonRequest<{ skillEnabled: boolean }>("/api/knowledge/skill", {
      method: "POST",
      body: { enabled },
    });
    setSkillBusy(false);
    if (!res.ok) {
      setSkillError(
        actionFailureMessage(res, `${enabled ? "Enabling" : "Disabling"} the skill failed.`),
      );
      return;
    }
    setSkillError(null);
    // Patched in place rather than by reloading the status, which would walk
    // the whole vault again to answer a question about one boolean.
    setKnowledge((prev) => (prev ? { ...prev, skillEnabled: res.data.skillEnabled } : prev));
  }, []);

  useEffect(() => {
    fetch("/api/storage", { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw new Error(`the server answered ${r.status}`);
        setStorage((await r.json()) as StorageReportDTO);
      })
      .catch((err: unknown) =>
        setStorageError(err instanceof Error ? err.message : String(err)),
      );
  }, []);

  useEffect(() => {
    // A failed read leaves the picker holding only the stored value, which is
    // what `agentsLoaded` guards: without it a list that never arrived would
    // report the saved default as an agent that no longer exists.
    fetch("/api/agents", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        setAgents(d.agents ?? []);
        setAmbientAgents(d.ambient ?? []);
        setAgentsLoaded(true);
      })
      .catch(() => void 0);
  }, []);

  return {
    agents,
    ambientAgents,
    agentsLoaded,
    storage,
    storageError,
    plugins,
    pluginsError,
    pluginBusy,
    togglePlugin,
    tools,
    toolsError,
    loadTools,
    knowledge,
    knowledgeError,
    skillBusy,
    skillError,
    toggleSkill,
    loadKnowledge,
    modelDraft,
    setModelDraft,
    discovery,
    setDiscovery,
    discoveryError,
    setDiscoveryError,
    discoveryBusy,
    setDiscoveryBusy,
    codexModelDraft,
    setCodexModelDraft,
    codexDiscovery,
    setCodexDiscovery,
    codexDiscoveryError,
    setCodexDiscoveryError,
    codexDiscoveryBusy,
    setCodexDiscoveryBusy,
  };
}
