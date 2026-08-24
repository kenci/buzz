import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { relayClient } from "@/shared/api/relayClient";
import type { RelayEvent } from "@/shared/api/types";
import { KIND_MESSAGE_STATUS } from "@/shared/constants/kinds";
import { getChannelIdFromTags } from "@/features/messages/lib/threading";
import { normalizePubkey } from "@/shared/lib/pubkey";

export type AgentMessageStatus = "read" | "working" | "done" | "failed";

export type AgentMessageStatusEntry = {
  agentPubkey: string;
  status: AgentMessageStatus;
  updatedAt: number;
};

type AgentMessageStatusContextValue = {
  currentPubkey: string | null;
  statuses: ReadonlyMap<string, AgentMessageStatusEntry>;
};

const EMPTY_STATUSES = new Map<string, AgentMessageStatusEntry>();

const AgentMessageStatusContext = createContext<AgentMessageStatusContextValue>(
  {
    currentPubkey: null,
    statuses: EMPTY_STATUSES,
  },
);

const VALID_STATUSES = new Set<AgentMessageStatus>([
  "read",
  "working",
  "done",
  "failed",
]);

function getTagValue(event: RelayEvent, name: string): string | null {
  return event.tags.find((tag) => tag[0] === name)?.[1] ?? null;
}

function parseStatus(event: RelayEvent): AgentMessageStatus | null {
  const value = getTagValue(event, "status") ?? event.content.trim();
  return VALID_STATUSES.has(value as AgentMessageStatus)
    ? (value as AgentMessageStatus)
    : null;
}

function isMessageStatusEventFor(
  event: RelayEvent,
  channelId: string,
  recipientPubkey: string,
) {
  return (
    event.kind === KIND_MESSAGE_STATUS &&
    getChannelIdFromTags(event.tags) === channelId &&
    getTagValue(event, "p")?.toLowerCase() === recipientPubkey &&
    getTagValue(event, "e") !== null
  );
}

function useAgentMessageStatuses(
  channelId: string | null,
  currentPubkey: string | undefined,
) {
  const normalizedPubkey = currentPubkey
    ? normalizePubkey(currentPubkey)
    : null;
  const [statuses, setStatuses] =
    useState<Map<string, AgentMessageStatusEntry>>(EMPTY_STATUSES);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset live status map when the visible channel or recipient changes
  useEffect(() => {
    setStatuses(EMPTY_STATUSES);
  }, [channelId, normalizedPubkey]);

  useEffect(() => {
    if (!channelId || !normalizedPubkey) {
      return;
    }

    let disposed = false;
    let cleanup: (() => Promise<void>) | undefined;

    relayClient
      .subscribeToMessageStatuses(channelId, normalizedPubkey, (event) => {
        if (
          disposed ||
          !isMessageStatusEventFor(event, channelId, normalizedPubkey)
        ) {
          return;
        }

        const messageId = getTagValue(event, "e");
        const status = parseStatus(event);
        if (!messageId || !status) {
          return;
        }

        setStatuses((current) => {
          const next = new Map(current);
          next.set(messageId, {
            agentPubkey: event.pubkey.toLowerCase(),
            status,
            updatedAt: event.created_at * 1_000,
          });

          // Statuses are live-only and should not grow without bound in a
          // long-lived desktop session. Keep the most recent 500 message ids.
          if (next.size > 500) {
            const oldest = [...next.entries()].sort(
              ([, left], [, right]) => left.updatedAt - right.updatedAt,
            )[0]?.[0];
            if (oldest) {
              next.delete(oldest);
            }
          }
          return next;
        });
      })
      .then((dispose) => {
        if (disposed) {
          void dispose();
          return;
        }
        cleanup = dispose;
      })
      .catch((error) => {
        console.error(
          "Failed to subscribe to agent message statuses",
          channelId,
          error,
        );
      });

    return () => {
      disposed = true;
      if (cleanup) {
        void cleanup();
      }
    };
  }, [channelId, normalizedPubkey]);

  return statuses;
}

export function AgentMessageStatusProvider({
  channelId,
  currentPubkey,
  children,
}: {
  channelId: string | null;
  currentPubkey?: string;
  children: ReactNode;
}) {
  const statuses = useAgentMessageStatuses(channelId, currentPubkey);
  const value = useMemo(
    () => ({
      currentPubkey: currentPubkey ? normalizePubkey(currentPubkey) : null,
      statuses,
    }),
    [currentPubkey, statuses],
  );

  return (
    <AgentMessageStatusContext.Provider value={value}>
      {children}
    </AgentMessageStatusContext.Provider>
  );
}

export function useAgentMessageStatus(
  messageId: string,
  messagePubkey?: string | null,
) {
  const { currentPubkey, statuses } = useContext(AgentMessageStatusContext);
  if (
    !currentPubkey ||
    !messagePubkey ||
    normalizePubkey(messagePubkey) !== currentPubkey
  ) {
    return null;
  }
  return statuses.get(messageId) ?? null;
}
