declare module "@novnc/novnc" {
  export interface RfbClipboardEvent extends Event {
    detail: {
      text: string;
    };
  }

  export default class RFB {
    scaleViewport: boolean;
    resizeSession: boolean;
    clipViewport: boolean;
    constructor(
      target: HTMLElement,
      url: string,
      options?: {
        shared?: boolean;
        credentials?: { username?: string; password?: string; target?: string };
      }
    );
    addEventListener(
      type: "connect" | "disconnect" | "credentialsrequired",
      listener: () => void
    ): void;
    addEventListener(
      type: "clipboard",
      listener: (event: RfbClipboardEvent) => void
    ): void;
    removeEventListener(
      type: "connect" | "disconnect" | "credentialsrequired",
      listener: () => void
    ): void;
    removeEventListener(
      type: "clipboard",
      listener: (event: RfbClipboardEvent) => void
    ): void;
    clipboardPasteFrom(text: string): void;
    focus(): void;
    disconnect(): void;
  }
}
