// The result of `findMany`: an array of records that also knows whether more
// pages exist and can fetch them.

export type PageInfo = {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  startCursor: string | undefined;
  endCursor: string | undefined;
};

export type PageLoader<Item> = (direction: "next" | "previous") => Promise<RecordList<Item>>;

export class RecordList<Item> extends Array<Item> {
  hasNextPage = false;
  hasPreviousPage = false;
  startCursor: string | undefined = undefined;
  endCursor: string | undefined = undefined;
  #loadPage: PageLoader<Item> | undefined;

  // `.map()`, `.filter()` and friends return plain arrays.
  static get [Symbol.species]() {
    return Array;
  }

  static create<Item>(
    items: Item[],
    pageInfo: PageInfo,
    loadPage?: PageLoader<Item>
  ): RecordList<Item> {
    const list = new RecordList<Item>();
    for (const item of items) list.push(item);
    list.hasNextPage = pageInfo.hasNextPage;
    list.hasPreviousPage = pageInfo.hasPreviousPage;
    list.startCursor = pageInfo.startCursor;
    list.endCursor = pageInfo.endCursor;
    list.#loadPage = loadPage;
    return list;
  }

  async nextPage(): Promise<RecordList<Item>> {
    if (!this.hasNextPage || !this.#loadPage) {
      throw new Error("Cannot request the next page: there is none");
    }
    return this.#loadPage("next");
  }

  async previousPage(): Promise<RecordList<Item>> {
    if (!this.hasPreviousPage || !this.#loadPage) {
      throw new Error("Cannot request the previous page: there is none");
    }
    return this.#loadPage("previous");
  }

  toJSON(): Item[] {
    return [...this];
  }
}
