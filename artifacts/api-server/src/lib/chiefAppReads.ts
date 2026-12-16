import type { IRouter, Request, Response } from "express";
import { ActivityMutationError } from "./activityMutations";
import { setAppUser } from "./appRequest";
import type { ChiefViewer } from "./chiefOfStaffRead";

type Handler = (req: Request, res: Response, next: (err?: unknown) => void) => unknown;
type Layer = {
  route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> };
};

/** Finds the screen's own GET handler on an app router. Connector reads call
 * the exact handler (filters, masking, archive rules) the UI calls. A missing
 * route throws, and the registration test checks every path exists. */
export function findAppGet(router: IRouter, path: string): Handler {
  const layer = (router.stack as unknown as Layer[]).find(
    (entry) => entry.route?.path === path && entry.route.methods.get,
  );
  const handle = layer?.route?.stack.at(-1)?.handle;
  if (!handle) throw new Error(`App read route GET ${path} is not registered.`);
  return handle;
}

export async function invokeAppRead(
  router: IRouter,
  path: string,
  viewer: ChiefViewer,
  input: { params?: Record<string, string>; query?: Record<string, unknown> } = {},
): Promise<unknown> {
  const handler = findAppGet(router, path);
  const req = { params: input.params ?? {}, query: input.query ?? {}, body: {}, headers: {} } as unknown as Request;
  setAppUser(req, viewer as Parameters<typeof setAppUser>[1]);
  return new Promise((resolve, reject) => {
    let status = 200;
    let done = false;
    const finish = (fn: () => void) => { if (!done) { done = true; fn(); } };
    const res = {
      get headersSent() { return done; },
      status(code: number) { status = code; return res; },
      setHeader() { return res; },
      set() { return res; },
      json(value: unknown) {
        finish(() => {
          if (status >= 400) {
            const message = value && typeof value === "object" && "message" in value &&
              typeof (value as { message?: unknown }).message === "string"
              ? (value as { message: string }).message
              : status === 404 ? "Not found, or not visible to you." : "The CRM refused this read.";
            reject(new ActivityMutationError(status, message));
          } else resolve(value);
        });
        return res;
      },
      end() { finish(() => status >= 400 ? reject(new ActivityMutationError(status, "The CRM refused this read.")) : resolve(undefined)); return res; },
    };
    try {
      const out = handler(req, res as unknown as Response, (err?: unknown) =>
        finish(() => reject(err ?? new Error("The CRM read produced no response."))));
      if (out && typeof (out as Promise<unknown>).catch === "function") {
        (out as Promise<unknown>).catch((err) => finish(() => reject(err)));
      }
    } catch (err) {
      finish(() => reject(err));
    }
  });
}
