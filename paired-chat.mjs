import { createRequire } from "node:module";

// Orca 1.4.323 advertises structured chat support on agent.read but not on
// session.tabs.activate. The host filters unsupported tabs before lookup.
// Keep the CLI's pairing, preflight and response handling. Scope the extra
// formats to the activation request, without changing shared CLI exports.
export function chatTransport(base, load) {
  const { STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY: chat,
    CLAUDE_STRUCTURED_AGENT_SESSION_RUNTIME_CAPABILITY: claude } =
    load("../../shared/agent-session/capabilities/agent-session-runtime-capabilities.js");
  const { STRUCTURED_AGENT_SESSION_REGISTERED_AGENTS_RUNTIME_CAPABILITY: registered,
    PI_STRUCTURED_DIALOGS_RUNTIME_CAPABILITY: pi } =
    load("../../shared/agent-session/capabilities/structured-agent-session-surface-capabilities.js");
  const formats = [chat, claude, registered, pi].filter(Boolean);
  const defaults = base.CLI_CLIENT_CAPABILITIES ?? base.default?.CLI_CLIENT_CAPABILITIES;
  if (!chat || !Array.isArray(defaults)) throw Error("Orca 原生聊天协议不可用");
  if (formats.every(name => defaults.includes(name))) return base;
  const capabilities = [...new Set([...defaults, ...formats])];
  const { sendRemoteRuntimeRequestOnSocket } =
    load("../../shared/remote-runtime/requests/remote-runtime-request-socket.js");
  const { readRuntimeRpcStagedReply } =
    load("../../shared/remote-runtime/requests/runtime-rpc-staged-reply-read.js");
  const { RUNTIME_RPC_READ_STAGED_REPLY_METHOD } =
    load("../../shared/remote-runtime/rpc/runtime-rpc-staged-reply.js");

  async function send(connection, method, params, timeout, validate, envelope, selection, signal, responseTimeout) {
    const reply = await sendRemoteRuntimeRequestOnSocket(connection, method, params, timeout,
      envelope, validate, signal, capabilities, selection, undefined, undefined, undefined, responseTimeout);
    return readRuntimeRpcStagedReply(reply, part => base.sendWebSocketRequest(
      connection, RUNTIME_RPC_READ_STAGED_REPLY_METHOD, part, timeout, undefined, signal));
  }
  return {
    ...base,
    sendWebSocketRequestWithStatusPreflight: send,
    sendWebSocketRequest(connection, method, params, timeout, envelope, signal, responseTimeout) {
      return send(connection, method, params, timeout, undefined, envelope, undefined, signal, responseTimeout);
    },
  };
}

export function enablePairedChat(client, file) {
  if (typeof client.getRemoteCompat !== "function") return;
  const original = client.getRemoteCompat.bind(client);
  const load = createRequire(file);
  let configured;
  client.getRemoteCompat = async () => {
    const gate = await original();
    if (configured !== gate) {
      const send = gate.send.bind(gate);
      let transport;
      gate.send = args => {
        if (args.method !== "session.tabs.activate") return send(args);
        transport ??= chatTransport(args.transport, load);
        return send({ ...args, transport });
      };
      configured = gate;
    }
    return gate;
  };
}
