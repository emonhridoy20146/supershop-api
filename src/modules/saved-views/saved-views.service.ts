import { CONFLICT_REASONS, MAX_SAVED_VIEWS_PER_SCREEN, type SavedViewDto } from "@supershop/shared";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, duplicateError, notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as savedViewsRepository from "./saved-views.repository";
import type { SavedViewRow } from "./saved-views.repository";

const DUPLICATE_NAME = "You already have a view with this name on this screen";

function toDto(
  context: AuthedContext,
  row: { view: SavedViewRow; ownerName: string },
): SavedViewDto {
  const { view } = row;
  return {
    id: view.id,
    screen: view.screen,
    name: view.name,
    config: view.config,
    isShared: view.isShared,
    isMine: view.userId === context.actor.id,
    owner: { id: view.userId, name: row.ownerName },
    createdAt: view.createdAt.toISOString(),
    updatedAt: view.updatedAt.toISOString(),
  };
}

/** A view the caller may read: their own, or one a colleague shares. */
async function loadVisible(context: AuthedContext, id: string) {
  const row = await savedViewsRepository.findView(db, id);
  if (!row || (row.view.userId !== context.actor.id && !row.view.isShared)) {
    throw notFound("Saved view");
  }
  return row;
}

/** Only the owner changes or deletes a view; a colleague's shared view is read-only. */
async function loadOwn(context: AuthedContext, id: string) {
  const row = await loadVisible(context, id);
  if (row.view.userId !== context.actor.id) {
    throw new AppError("FORBIDDEN", "Only the person who saved this view can change it");
  }
  return row;
}

export async function list(context: AuthedContext, screen: string): Promise<SavedViewDto[]> {
  const rows = await savedViewsRepository.listForScreen(db, context.actor.id, screen);
  return rows.map((row) => toDto(context, row));
}

/** Saves a view for the caller. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: {
    id: string;
    screen: string;
    name: string;
    config: Record<string, unknown>;
    isShared: boolean;
  },
): Promise<{ view: SavedViewDto; created: boolean }> {
  const existing = await savedViewsRepository.findView(db, body.id);
  if (existing) {
    if (existing.view.userId !== context.actor.id || existing.view.screen !== body.screen) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different view already has this id");
    }
    return { view: toDto(context, existing), created: false };
  }
  const count = await savedViewsRepository.countOwn(db, context.actor.id, body.screen);
  if (count >= MAX_SAVED_VIEWS_PER_SCREEN) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      {
        path: "name",
        message: `You can save up to ${MAX_SAVED_VIEWS_PER_SCREEN} views per screen; delete one first`,
      },
    ]);
  }
  try {
    await savedViewsRepository.insertView(db, { ...body, userId: context.actor.id });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION)) throw duplicateError("name", DUPLICATE_NAME);
    throw error;
  }
  return { view: toDto(context, await loadVisible(context, body.id)), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: {
    name?: string | undefined;
    config?: Record<string, unknown> | undefined;
    isShared?: boolean | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<SavedViewDto> {
  const { view } = await loadOwn(context, id);
  if (body.ifUnmodifiedSince && view.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "This view was changed elsewhere. Reload and try again.",
    );
  }
  try {
    await savedViewsRepository.updateView(db, id, {
      name: body.name ?? view.name,
      config: body.config ?? view.config,
      isShared: body.isShared ?? view.isShared,
      updatedAt: new Date(),
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION)) throw duplicateError("name", DUPLICATE_NAME);
    throw error;
  }
  return toDto(context, await loadVisible(context, id));
}

export async function remove(context: AuthedContext, id: string): Promise<void> {
  await loadOwn(context, id);
  await savedViewsRepository.deleteView(db, id);
}
