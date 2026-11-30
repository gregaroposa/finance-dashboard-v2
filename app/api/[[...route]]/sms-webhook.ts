// app/api/sms-webhook.ts
import { Hono } from "hono";
import { z } from "zod";
import { eq, inArray } from "drizzle-orm";
import { db } from "@/db/drizzle";
import { accounts, transactions } from "@/db/schema";
import { createId } from "@paralleldrive/cuid2";
import {
  parseBankMessage,
  parseWebhookJsonBody,
} from "@/lib/bank-message-parser";

const app = new Hono();

const payloadSchema = z.object({
  message: z.string().min(1),
  secret: z.string().min(1),
  sender: z.string().optional(),
  title: z.string().optional(),
  date: z.string().optional(),
});

function normalizeEnvValue(value: string | undefined): string | undefined {
  const cleaned = value?.trim().replace(/^['"]|['"]$/g, "");
  return cleaned || undefined;
}

function collectPrefixedEnvEntries(
  prefix: string
): Array<{ envKey: string; accountId: string }> {
  const entries: Array<{ envKey: string; accountId: string }> = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith(prefix)) continue;
    const normalized = normalizeEnvValue(value);
    if (normalized) entries.push({ envKey: key, accountId: normalized });
  }
  return entries;
}

type AccountRecord = { id: string; userId: string };
type AccountResolution =
  | { ok: true; account: AccountRecord }
  | {
      ok: false;
      error: string;
      accountEnvKey?: string;
      accountId?: string;
      conflictingEnvKeys?: string[];
    };

async function resolveExplicitDefaultAccount(): Promise<AccountResolution | null> {
  for (const envKey of ["DEFAULT_CARD_ACCOUNT", "DEFAULT_ACCOUNT_ID"] as const) {
    const accountId = normalizeEnvValue(process.env[envKey]);
    if (!accountId) continue;

    const [account] = await db
      .select({ id: accounts.id, userId: accounts.userId })
      .from(accounts)
      .where(eq(accounts.id, accountId));

    if (!account) {
      return {
        ok: false,
        error: "Mapped account not found",
        accountEnvKey: envKey,
        accountId,
      };
    }
    return { ok: true, account };
  }
  return null;
}

async function resolveAccount(
  accountEnvKey: string | null
): Promise<AccountResolution> {
  if (accountEnvKey) {
    const accountId = normalizeEnvValue(
      process.env[accountEnvKey as keyof NodeJS.ProcessEnv]
    );
    if (!accountId) {
      // If a card suffix env var like CARD_5841 isn't set yet, allow DEFAULT_CARD_ACCOUNT / DEFAULT_ACCOUNT_ID
      if (accountEnvKey.startsWith("CARD_")) {
        const defaultRes = await resolveExplicitDefaultAccount();
        if (defaultRes) return defaultRes;
      }
      return {
        ok: false,
        error: `Unknown account mapping for ${accountEnvKey}`,
        accountEnvKey,
      };
    }

    const [account] = await db
      .select({ id: accounts.id, userId: accounts.userId })
      .from(accounts)
      .where(eq(accounts.id, accountId));

    if (!account) {
      return {
        ok: false,
        error: "Mapped account not found",
        accountEnvKey,
        accountId,
      };
    }

    return { ok: true, account };
  }

  // Notification omitted card/IBAN digits (e.g. "Nakup 9,99 EUR pri MERCHANT...").
  // 1) Check explicit default env vars first.
  const defaultRes = await resolveExplicitDefaultAccount();
  if (defaultRes) return defaultRes;

  // 2) Fall back to a single unambiguous valid account mapped via CARD_* or IBAN_*.
  for (const prefix of ["CARD_", "IBAN_"] as const) {
    const entries = collectPrefixedEnvEntries(prefix);
    const candidateIds = Array.from(new Set(entries.map((e) => e.accountId)));
    if (candidateIds.length === 0) continue;

    const matchedAccounts = await db
      .select({ id: accounts.id, userId: accounts.userId })
      .from(accounts)
      .where(inArray(accounts.id, candidateIds));

    if (matchedAccounts.length === 1) {
      return { ok: true, account: matchedAccounts[0] };
    }
    if (matchedAccounts.length > 1) {
      const matchedIds = new Set(matchedAccounts.map((a) => a.id));
      const conflictingEnvKeys = entries
        .filter((e) => matchedIds.has(e.accountId))
        .map((e) => e.envKey);
      return {
        ok: false,
        error:
          "Multiple accounts configured; set DEFAULT_CARD_ACCOUNT in environment variables",
        conflictingEnvKeys,
      };
    }
  }

  return {
    ok: false,
    error:
      "No mapped account found for card notification; set DEFAULT_CARD_ACCOUNT (or CARD_<suffix> / IBAN_<suffix>)",
  };
}

app.post("/", async (c) => {
  const rawText = await c.req.text().catch(() => "");
  const json = parseWebhookJsonBody(rawText);
  const parsed = payloadSchema.safeParse(json);
  if (!parsed.success) {
    return c.json({ error: "Invalid payload" }, 400);
  }

  const { message, sender, secret, title, date: providedDate } = parsed.data;

  // Secret check to prevent unauthorized requests
  if (
    !process.env.SMS_WEBHOOK_SECRET ||
    secret !== process.env.SMS_WEBHOOK_SECRET
  ) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  // Optional sender allow-list. If defined, the sender must match one from the list.
  // Supports phone numbers (e.g. "+38640123123") and app names (e.g. "mBank@Net", "OTP banka").
  const allowedSenders = (process.env.SMS_ALLOWED_SENDERS || "")
    .split(",")
    .map((s) => s.replace(/\s+/g, "").toLowerCase())
    .filter(Boolean);
  if (allowedSenders.length > 0) {
    const normalized = (sender || "").replace(/\s+/g, "").toLowerCase();
    if (!normalized || !allowedSenders.includes(normalized)) {
      return c.json({ error: "Sender not allowed" }, 401);
    }
  }

  let fallbackDate = new Date();
  if (providedDate) {
    const candidate = new Date(providedDate);
    if (!Number.isNaN(candidate.getTime())) {
      fallbackDate = candidate;
    }
  }

  const parsedMessage = parseBankMessage(message, {
    title,
    fallbackDate,
  });

  if (!parsedMessage) {
    console.warn("[sms-webhook] Could not parse message:", {
      title,
      message,
      sender,
    });
    return c.json(
      { error: "Could not parse message", receivedMessage: message },
      400
    );
  }

  const { date, amount, payee, notes, accountEnvKey } = parsedMessage;

  const resolved = await resolveAccount(accountEnvKey);
  if (!resolved.ok) {
    console.warn("[sms-webhook] Account resolution failed:", resolved);
    return c.json(
      {
        error: resolved.error,
        ...(resolved.accountEnvKey
          ? { accountEnvKey: resolved.accountEnvKey }
          : {}),
        ...(resolved.accountId ? { accountId: resolved.accountId } : {}),
        ...(resolved.conflictingEnvKeys
          ? { conflictingEnvKeys: resolved.conflictingEnvKeys }
          : {}),
      },
      400
    );
  }

  const { account } = resolved;

  // Insert transaction
  const [transaction] = await db
    .insert(transactions)
    .values({
      id: createId(),
      date,
      payee,
      amount,
      notes,
      accountId: account.id,
      categoryId: null,
    })
    .returning();

  return c.json({ data: transaction });
});

export default app;
