import type { StickerLibrary } from "../StickerLibrary.ts";
import type { Candidate, CandidateSource } from "../types.ts";

/** Figurinhas vistas no grupo (referências do acervo, reenviadas sem baixar). */
export class GroupLibrarySource implements CandidateSource {
  readonly name = "grupo";
  private readonly library: StickerLibrary;

  constructor(library: StickerLibrary) {
    this.library = library;
  }

  async candidates(repeatDays: number): Promise<Candidate[]> {
    await this.library.load();
    this.library.prune();
    return this.library.eligible(repeatDays).map((it) => ({
      key: `grupo:${it.id}`,
      sound: it.sound,
      source: this.name,
      load: async () => ({ type: "ref", ref: it }),
      markPosted: () => this.library.markPosted(it.id),
      markFailed: () => this.library.markFailed(it.id),
    }));
  }
}
