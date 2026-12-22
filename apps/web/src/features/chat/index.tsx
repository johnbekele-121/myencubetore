import { ChatPanel, type ChatPanelProps } from "./ChatPanel";

/** Lazy-loaded by the shell on first open. */
export default function Chat(props: ChatPanelProps) {
  return <ChatPanel {...props} />;
}
