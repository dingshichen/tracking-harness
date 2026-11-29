declare module "@novnc/novnc" {
  export default class RFB {
    scaleViewport: boolean;
    resizeSession: boolean;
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
    removeEventListener(
      type: "connect" | "disconnect" | "credentialsrequired",
      listener: () => void
    ): void;
    disconnect(): void;
  }
}
