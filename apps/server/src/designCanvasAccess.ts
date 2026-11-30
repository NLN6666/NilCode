/**
 * designCanvasAccess - the one server-side answer to "does this host serve the design canvas?".
 *
 * Every gate reads this module: the `canvas.*` RPCs and their event stream, the canvas library
 * store's writes, the agent canvas tools and the per-turn canvas context. This fork serves the
 * canvas on every host without the upstream Synara Pro check, so access is always granted and
 * never changes.
 *
 * @module designCanvasAccess
 */
import {
  DESIGN_CANVAS_PRO_REQUIRED_CODE,
  DESIGN_CANVAS_PRO_REQUIRED_MESSAGE,
  type ServerDesignCanvasAccess,
  WsRpcError,
} from "@synara/contracts";

export function isDesignCanvasEnabled(): boolean {
  return true;
}

export function designCanvasAccess(): ServerDesignCanvasAccess {
  return { access: isDesignCanvasEnabled() ? "granted" : "locked" };
}

export function designCanvasProRequiredError(): WsRpcError {
  return new WsRpcError({
    message: DESIGN_CANVAS_PRO_REQUIRED_MESSAGE,
    code: DESIGN_CANVAS_PRO_REQUIRED_CODE,
    retryable: false,
  });
}

/** Throws the stable refusal unless the canvas is unlocked right now. */
export function requireDesignCanvas(): void {
  if (!isDesignCanvasEnabled()) throw designCanvasProRequiredError();
}

/** Access never flips, so `listener` is never called. */
export function onDesignCanvasAccessChange(
  _listener: (access: ServerDesignCanvasAccess) => void,
): () => void {
  return () => {};
}
