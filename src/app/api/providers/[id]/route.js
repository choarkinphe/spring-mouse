import { isMagpieProvider, normalizeMagpieBaseUrl } from "open-sse/shared/magpieGateway.js";
import { NextResponse } from "next/server";
import {
  getProviderConnectionById,
  getProviderConnections,
  getMouseById,
  getAvailableMouseById,
  updateProviderConnection,
  updateProviderConnectionHealth,
  deleteProviderConnection,
} from "@/models";
import { supportsMouseExecution } from "@/shared/constants/mouseSupport";
import { moveProviderConnectionToPosition } from "@/lib/db/repos/connectionOrdering";
import { normalizeScheduleForStorage } from "@/shared/utils/schedule.js";
import { purgeChannelModelRowsByProviderId } from "@/lib/db/modelCleanup";

function isHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeProxyConfig(body = {}) {
  const hasAnyProxyField =
    Object.prototype.hasOwnProperty.call(body, "connectionProxyEnabled") ||
    Object.prototype.hasOwnProperty.call(body, "connectionProxyUrl") ||
    Object.prototype.hasOwnProperty.call(body, "connectionNoProxy");

  if (!hasAnyProxyField) return { hasAnyProxyField: false };

  const enabled = body?.connectionProxyEnabled === true;
  const url = typeof body?.connectionProxyUrl === "string" ? body.connectionProxyUrl.trim() : "";
  const noProxy = typeof body?.connectionNoProxy === "string" ? body.connectionNoProxy.trim() : "";

  if (enabled && !url) {
    return {
      hasAnyProxyField: true,
      error: "Connection proxy URL is required when connection proxy is enabled",
    };
  }

  return {
    hasAnyProxyField: true,
    connectionProxyEnabled: enabled,
    connectionProxyUrl: url,
    connectionNoProxy: noProxy,
  };
}

function shouldMergeProviderSpecificData(existing, incoming, hasLegacyProxy) {
  return existing !== undefined || incoming !== undefined || hasLegacyProxy;
}

// GET /api/providers/[id] - Get single connection
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    // Hide sensitive fields
    const result = { ...connection };
    delete result.apiKey;
    delete result.accessToken;
    delete result.refreshToken;
    delete result.idToken;

    return NextResponse.json({ connection: result });
  } catch (error) {
    console.log("Error fetching connection:", error);
    return NextResponse.json({ error: "Failed to fetch connection" }, { status: 500 });
  }
}

// PUT /api/providers/[id] - Update connection
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const {
      name,
      priority,
      globalPriority,
      defaultModel,
      isActive,
      mouseId,
      apiKey,
      testStatus,
      lastError,
      lastErrorAt,
      providerSpecificData,
      schedule,
    } = body;

    const existing = await getProviderConnectionById(id);
    if (!existing) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    const proxyConfig = normalizeProxyConfig(body);
    if (proxyConfig.error) {
      return NextResponse.json({ error: proxyConfig.error }, { status: 400 });
    }

    // The account drawer sends a slot number ("3" means "become the 3rd
    // account"); every other caller keeps the legacy weight semantics, where
    // the number is a sort weight that gets renumbered afterwards.
    const positionMode = body.priorityMode === "position";
    const requestedPosition = positionMode ? Number.parseInt(priority, 10) : Number.NaN;
    const moveToPosition = Number.isFinite(requestedPosition) && requestedPosition > 0
      ? requestedPosition
      : null;

    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (priority !== undefined && !positionMode) updateData.priority = priority;
    if (globalPriority !== undefined) updateData.globalPriority = globalPriority;
    if (defaultModel !== undefined) updateData.defaultModel = defaultModel;
    if (isActive !== undefined) updateData.isActive = isActive;
    if (mouseId !== undefined) {
      if (mouseId === null || mouseId === "") {
        updateData.mouseId = null;
      } else if (!supportsMouseExecution(existing.provider)) {
        // Binding would be accepted but ignored at request time — the executor
        // never reaches BaseExecutor.execute(), so traffic keeps going out
        // locally. Refuse it instead of showing a routing decision that is not real.
        return NextResponse.json(
          { error: `Provider "${existing.provider}" does not support Mouse execution` },
          { status: 400 },
        );
      } else if (mouseId === existing.mouseId) {
        const mouse = await getMouseById(mouseId);
        if (!mouse) {
          return NextResponse.json({ error: "Selected Mouse not found" }, { status: 400 });
        }
        updateData.mouseId = mouse.id;
      } else {
        const mouse = await getAvailableMouseById(mouseId);
        if (!mouse) {
          return NextResponse.json({ error: "Selected Mouse is not online" }, { status: 400 });
        }
        updateData.mouseId = mouse.id;
      }
    }
    if (apiKey && existing.authType === "apikey") updateData.apiKey = apiKey;
    if (testStatus !== undefined) updateData.testStatus = testStatus;
    if (lastError !== undefined) updateData.lastError = lastError;
    if (lastErrorAt !== undefined) updateData.lastErrorAt = lastErrorAt;

    // The account's enable window. `null` clears it (back to always-on); a
    // malformed window is rejected here instead of stored, because the request
    // path reads an unreadable window as "open" and would hide the typo.
    if (schedule !== undefined) {
      if (schedule === null) {
        updateData.schedule = null;
      } else {
        const normalizedSchedule = normalizeScheduleForStorage(schedule);
        if (!normalizedSchedule) {
          return NextResponse.json(
            { error: "Enable window must use HH:MM windows with distinct start and end times" },
            { status: 400 },
          );
        }
        updateData.schedule = normalizedSchedule;
      }
    }

    // An account-level upstream address. Empty means "no instruction" rather than
    // "no address": a custom node mirrors its address into every account, so
    // blanking the field would drop the request to the library default instead
    // of back to the channel's value.
    const incomingSpecificData = { ...(providerSpecificData || {}) };
    if (incomingSpecificData.baseUrl !== undefined) {
      const candidate = String(incomingSpecificData.baseUrl ?? "").trim();
      if (!candidate) {
        delete incomingSpecificData.baseUrl;
      } else if (!isHttpUrl(candidate)) {
        return NextResponse.json(
          { error: "Base URL must be a valid http(s) URL" },
          { status: 400 },
        );
      } else {
        incomingSpecificData.baseUrl = isMagpieProvider(existing.provider) ? normalizeMagpieBaseUrl(candidate) : candidate.replace(/\/+$/, "");
        if (!incomingSpecificData.baseUrl) return NextResponse.json({ error: "请输入有效的 Magpie API 地址" }, { status: 400 });
      }
    }

    if (
      shouldMergeProviderSpecificData(
        existing.providerSpecificData,
        providerSpecificData,
        proxyConfig.hasAnyProxyField
      )
    ) {
      updateData.providerSpecificData = {
        ...(existing.providerSpecificData || {}),
        ...incomingSpecificData,
      };

      if (proxyConfig.hasAnyProxyField) {
        updateData.providerSpecificData.connectionProxyEnabled = proxyConfig.connectionProxyEnabled;
        updateData.providerSpecificData.connectionProxyUrl = proxyConfig.connectionProxyUrl;
        updateData.providerSpecificData.connectionNoProxy = proxyConfig.connectionNoProxy;
      }

      delete updateData.providerSpecificData.proxyPoolId;
    }

    // Recovery is separate from a normal/bulk enable. The operator must confirm
    // the upstream lifted the restriction; a successful billing probe is not proof.
    if (body.recoverRestriction === true && isActive !== true) {
      return NextResponse.json({ error: "Restriction recovery requires explicit isActive: true" }, { status: 400 });
    }
    let updated = await updateProviderConnection(id, updateData);
    if (body.recoverRestriction === true) {
      updated = await updateProviderConnectionHealth(id, (current) => ({ update: {
        isActive: true, accountRestriction: null,
        testStatus: "active", testStatusUntil: null,
        lastError: null, lastErrorAt: null, errorCode: null,
        healthRevision: (current.healthRevision || 0) + 1,
      } }));
    }

    // Slot moves run after the field updates, so their renumbering cannot be
    // undone by another priority write from this same request.
    if (moveToPosition !== null) {
      const moved = await moveProviderConnectionToPosition(id, moveToPosition);
      if (moved) updated = { ...updated, priority: moved.priority };
    }

    // Hide sensitive fields
    const result = { ...updated };
    delete result.apiKey;
    delete result.accessToken;
    delete result.refreshToken;
    delete result.idToken;

    return NextResponse.json({ connection: result });
  } catch (error) {
    console.log("Error updating connection:", error);
    return NextResponse.json({ error: "Failed to update connection" }, { status: 500 });
  }
}

// DELETE /api/providers/[id] - Delete connection
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;

    // Capture the channel identity before the row disappears.
    const connection = await getProviderConnectionById(id);
    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    const deleted = await deleteProviderConnection(id);
    if (!deleted) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    // Only sweep model rows when this was the channel's last account: a preset
    // provider (e.g. codex) can hold several connections that share one alias,
    // and removing one must not delete the models the others still serve.
    const remaining = await getProviderConnections({ provider: connection.provider });
    if (remaining.length === 0) {
      await purgeChannelModelRowsByProviderId(connection.provider, connection);
    }

    return NextResponse.json({ message: "Connection deleted successfully" });
  } catch (error) {
    console.log("Error deleting connection:", error);
    return NextResponse.json({ error: "Failed to delete connection" }, { status: 500 });
  }
}
