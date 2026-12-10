// `connections.shopify`: how action and lib code reaches the Shopify Admin
// API for a shop. The client itself is supplied by a factory, so tests and
// environments without Shopify credentials can plug in their own.

export type ShopifyClient = {
  /** Run an Admin GraphQL operation; resolves with the response `data`. */
  graphql<Data = unknown>(
    query: string,
    variables?: Record<string, unknown>
  ): Promise<Data>;
  /**
   * GET a REST Admin API resource, for example `orders.json`. Resolves with
   * the response body and the cursor of the next page. Optional: test clients
   * may leave it out.
   */
  restGet?<Body = unknown>(
    path: string,
    query?: Record<string, string>
  ): Promise<{ body: Body; nextPageInfo: string | undefined }>;
};

export type ShopifyClientFactory = (shopId: string) => ShopifyClient;

export type Connections = {
  shopify: {
    /** Client for the current shop; undefined when no shop is selected. */
    readonly current: ShopifyClient | undefined;
    readonly currentShopId: string | undefined;
    /** Select the shop that `current` talks to (webhooks, jobs, cron). */
    setCurrentShop(shopId: unknown): Promise<void>;
    forShopId(shopId: unknown): Promise<ShopifyClient>;
    readonly currentSession: { userId: string | undefined } | undefined;
    readonly currentAppProxy:
      | { loggedInCustomerId: string | undefined }
      | undefined;
    readonly apiKeys: string[];
    /** The models a sync from Shopify can be asked for. */
    readonly enabledModels: readonly EnabledModel[];
  };
};

export type EnabledModel = {
  apiIdentifier: string;
  /** True when no webhook reports the model: only a sync updates it. */
  syncOnly: boolean;
};

export type ConnectionsOptions = {
  clientFactory: ShopifyClientFactory;
  shopId?: string;
  /** False when the shop comes from an App Proxy request, not a sign-in. */
  signedIn?: boolean;
  userId?: string;
  appProxy?: { loggedInCustomerId: string | undefined };
  apiKey?: string;
  enabledModels?: readonly EnabledModel[];
};

export function createConnections(options: ConnectionsOptions): Connections {
  let currentShopId = options.shopId;
  const clients = new Map<string, ShopifyClient>();

  const clientFor = (shopId: string): ShopifyClient => {
    let client = clients.get(shopId);
    if (!client) {
      client = options.clientFactory(shopId);
      clients.set(shopId, client);
    }
    return client;
  };

  return {
    shopify: {
      get current() {
        return currentShopId ? clientFor(currentShopId) : undefined;
      },
      get currentShopId() {
        return currentShopId;
      },
      async setCurrentShop(shopId) {
        currentShopId = String(shopId);
      },
      async forShopId(shopId) {
        return clientFor(String(shopId));
      },
      get currentSession() {
        return (options.signedIn ??
          (options.userId !== undefined || options.shopId !== undefined))
          ? { userId: options.userId }
          : undefined;
      },
      get currentAppProxy() {
        return options.appProxy;
      },
      get apiKeys() {
        return options.apiKey ? [options.apiKey] : [];
      },
      get enabledModels() {
        return options.enabledModels ?? [];
      },
    },
  };
}
