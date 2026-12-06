/**
 * Roteia cada evento para o primeiro módulo que o aceita (ex.: música);
 * o resto vai para o handler padrão (StickerBot). Os módulos não se conhecem.
 */
import type { InboundEvent } from "./events.ts";

export interface MessageHandler {
  /** Decisão barata e sem efeitos colaterais. */
  accepts(event: InboundEvent): boolean;
  handle(event: InboundEvent): Promise<unknown>;
}

export class MessageRouter {
  private readonly handlers: readonly MessageHandler[];
  private readonly fallback: { handle(event: InboundEvent): Promise<unknown> };

  constructor(handlers: readonly MessageHandler[], fallback: { handle(event: InboundEvent): Promise<unknown> }) {
    this.handlers = handlers;
    this.fallback = fallback;
  }

  handle(event: InboundEvent): Promise<unknown> {
    const h = this.handlers.find((x) => x.accepts(event));
    return (h ?? this.fallback).handle(event);
  }
}
