import { NextResponse } from "next/server";
import { deleteProviderConnectionsByProvider, deleteProviderNode, getProviderConnections, getProviderNodeById, updateProviderConnection, updateProviderNode } from "@/models";
import { isCustomChannelIconSrc, normalizeCustomChannelIconSrc } from "@/shared/constants/customChannelIcons";
import { purgeChannelModelRowsByProviderId } from "@/lib/db/modelCleanup";

import { isMagpieProvider, normalizeMagpieBaseUrl } from "open-sse/shared/magpieGateway.js";

// PUT /api/provider-nodes/[id] - Update provider node
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const { name, prefix, apiType, baseUrl, icon } = body;
    const node = await getProviderNodeById(id);

    if (!node) {
      return NextResponse.json({ error: "Provider node not found" }, { status: 404 });
    }

    const iconProvided = Object.prototype.hasOwnProperty.call(body, "icon");
    const isIconOnlyUpdate = iconProvided
      && name === undefined
      && prefix === undefined
      && apiType === undefined
      && baseUrl === undefined;

    if (isIconOnlyUpdate) {
      if (icon != null && icon !== "" && !isCustomChannelIconSrc(icon)) {
        return NextResponse.json({ error: "Invalid channel icon" }, { status: 400 });
      }

      const updated = await updateProviderNode(id, { icon: normalizeCustomChannelIconSrc(icon) });
      const connections = await getProviderConnections({ provider: id });
      await Promise.all(connections.map((connection) => (
        updateProviderConnection(connection.id, {
          providerSpecificData: {
            ...(connection.providerSpecificData || {}),
            nodeIcon: updated.icon || "",
          },
        })
      )));

      return NextResponse.json({ node: updated });
    }

    if (!name?.trim()) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    if (!prefix?.trim()) {
      return NextResponse.json({ error: "Prefix is required" }, { status: 400 });
    }

    // Only validate apiType for OpenAI Compatible nodes
    if (node.type === "openai-compatible" && (!apiType || !["chat", "responses"].includes(apiType))) {
      return NextResponse.json({ error: "Invalid OpenAI compatible API type" }, { status: 400 });
    }

    if (!baseUrl?.trim()) {
      return NextResponse.json({ error: "Base URL is required" }, { status: 400 });
    }

    if (iconProvided && icon != null && icon !== "" && !isCustomChannelIconSrc(icon)) {
      return NextResponse.json({ error: "Invalid channel icon" }, { status: 400 });
    }
    const sanitizedIcon = iconProvided
      ? normalizeCustomChannelIconSrc(icon)
      : normalizeCustomChannelIconSrc(node.icon);

    let sanitizedBaseUrl = isMagpieProvider(id) ? normalizeMagpieBaseUrl(baseUrl) : baseUrl.trim();
    if (!sanitizedBaseUrl) return NextResponse.json({ error: "请输入有效的 Magpie API 地址" }, { status: 400 });
    
    // Sanitize Base URL for Anthropic Compatible
    if (node.type === "anthropic-compatible") {
      sanitizedBaseUrl = sanitizedBaseUrl.replace(/\/$/, "");
      if (sanitizedBaseUrl.endsWith("/messages")) {
        sanitizedBaseUrl = sanitizedBaseUrl.slice(0, -9); // remove /messages
      }
    }

    // Sanitize Base URL for Custom Embedding (strip trailing slash and /embeddings)
    if (node.type === "custom-embedding") {
      sanitizedBaseUrl = sanitizedBaseUrl.replace(/\/$/, "");
      if (sanitizedBaseUrl.endsWith("/embeddings")) {
        sanitizedBaseUrl = sanitizedBaseUrl.slice(0, -"/embeddings".length);
      }
    }

    const updates = {
      name: name.trim(),
      prefix: prefix.trim(),
      baseUrl: sanitizedBaseUrl,
      icon: sanitizedIcon,
    };

    if (node.type === "openai-compatible") {
      updates.apiType = apiType;
    }

    const updated = await updateProviderNode(id, updates);

    const previousBaseUrl = String(node.baseUrl || "").trim().replace(/\/+$/, "");
    const connections = await getProviderConnections({ provider: id });
    await Promise.all(connections.map((connection) => {
      // An account whose address differs from the channel's previous one has been
      // pinned on purpose, so a channel edit must not drag it along. Everything
      // else is still inheriting and keeps following the channel.
      const currentBaseUrl = String(connection.providerSpecificData?.baseUrl || "").trim().replace(/\/+$/, "");
      const inheritsChannelBaseUrl = !currentBaseUrl || currentBaseUrl === previousBaseUrl;
      return updateProviderConnection(connection.id, {
        providerSpecificData: {
          ...(connection.providerSpecificData || {}),
          prefix: prefix.trim(),
          apiType: node.type === "openai-compatible" ? apiType : undefined,
          ...(inheritsChannelBaseUrl ? { baseUrl: sanitizedBaseUrl } : {}),
          nodeName: updated.name,
          nodeIcon: updated.icon || "",
        }
      });
    }));

    return NextResponse.json({ node: updated });
  } catch (error) {
    console.log("Error updating provider node:", error);
    return NextResponse.json({ error: "Failed to update provider node" }, { status: 500 });
  }
}

// DELETE /api/provider-nodes/[id] - Delete provider node and its connections
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const node = await getProviderNodeById(id);

    if (!node) {
      return NextResponse.json({ error: "Provider node not found" }, { status: 404 });
    }

    await deleteProviderConnectionsByProvider(id);
    await deleteProviderNode(id);
    // Sweep the channel's model rows too, or they outlive it as orphans that
    // inflate /api/models and leak stale ids into pickers.
    await purgeChannelModelRowsByProviderId(id, { prefix: node.prefix });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error deleting provider node:", error);
    return NextResponse.json({ error: "Failed to delete provider node" }, { status: 500 });
  }
}
