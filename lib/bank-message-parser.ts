import { parse } from "date-fns";
import { tz } from "@date-fns/tz";

// Bank notifications carry Slovenian wall-clock times without an offset.
// Interpret them in this zone explicitly, otherwise the result depends on the
// server's TZ (UTC on Vercel) and late-evening transactions shift a day.
const BANK_TIME_ZONE = "Europe/Ljubljana";

export type ParsedBankMessage = {
  date: Date;
  amount: number;
  payee: string;
  notes?: string;
  accountEnvKey: string | null;
};

export type ParseBankMessageOptions = {
  title?: string;
  fallbackDate?: Date;
};

function parseEurAmountToMiliunits(amountStr: string): number | null {
  const cleaned = amountStr.trim().replace(/^[+-]/, "").replace(/\s+/g, "");
  if (!cleaned) return null;

  let normalized: string;
  if (cleaned.includes(",")) {
    // European/Slovenian format: "11,27" or "1.234,56"
    normalized = cleaned.replace(/\./g, "").replace(",", ".");
  } else if (/^\d+\.\d{1,2}$/.test(cleaned)) {
    // Dot-decimal format: "11.27"
    normalized = cleaned;
  } else {
    // Integer or dot-thousands without decimals: "1.000" or "100"
    normalized = cleaned.replace(/\./g, "");
  }

  const value = Number.parseFloat(normalized);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 1000);
}

function parseSlovenianDate(
  dateStr: string,
  timeStr: string | undefined,
  referenceDate: Date
): Date | null {
  const options = { in: tz(BANK_TIME_ZONE) };
  const parsed = timeStr
    ? parse(`${dateStr} ${timeStr}`, "dd.MM.yyyy HH:mm", referenceDate, options)
    : parse(dateStr, "dd.MM.yyyy", referenceDate, options);
  // Return a plain Date (not TZDate) so callers and the DB driver see a normal instant.
  return Number.isNaN(parsed.getTime()) ? null : new Date(parsed.getTime());
}

function extractIbanSuffix(value: string): string | null {
  // Matches masked or unmasked Slovenian IBANs such as:
  // "SI56***********8483", "SI56****8483", "SI56 0400 1004 0008 483"
  const ibanMatch = /\bSI\d{2}(?:[\d*\s\-]|X(?=[\d*X]))+/i.exec(value);
  if (!ibanMatch) return null;
  const compact = ibanMatch[0].replace(/[\s\-]/g, "");
  const suffixMatch = /(\d{4})$/.exec(compact);
  return suffixMatch ? suffixMatch[1] : null;
}

function extractCardSuffix(value: string): string | null {
  const maskedMatch = /(?:\*+|X+)(\d{3,4})\b/i.exec(value);
  if (maskedMatch) return maskedMatch[1];
  const digitsMatch = /(\d{4})\b/.exec(value);
  return digitsMatch ? digitsMatch[1] : null;
}

function extractCardSuffixFromFreeText(value: string): string | null {
  const maskedMatch = /(?:\*+|X+)(\d{3,4})\b/i.exec(value);
  if (maskedMatch) return maskedMatch[1];
  const labeledMatch = /\bkartic\w*\s+(?:\*+|X+)?(\d{3,4})\b/i.exec(value);
  return labeledMatch ? labeledMatch[1] : null;
}

function extractEurAmount(value: string): number | null {
  const match = /([+-]?\d[\d.,]*)\s*(?:EUR\b|€)/i.exec(value);
  if (!match) return null;
  return parseEurAmountToMiliunits(match[1]);
}

function normalizeUnicodeAndSpaces(text: string): string {
  // Normalize NFD diacritics (e.g. iOS "Rac\u030Cun") to NFC ("Račun")
  // and convert non-breaking / narrow spaces to regular spaces.
  return text.normalize("NFC").replace(/[\u00A0\u2007\u2009\u202F]/g, " ");
}

function normalizeMessageBody(
  message: string,
  explicitTitle?: string
): { title: string; body: string } {
  const normalizedMessage = normalizeUnicodeAndSpaces(message);
  const normalizedTitle = normalizeUnicodeAndSpaces(explicitTitle || "").trim();

  const lines = normalizedMessage
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return { title: normalizedTitle, body: "" };
  }

  let title = normalizedTitle;
  let bodyLines = lines;

  // When iOS Shortcuts passes Shortcut Input directly from a Notification trigger,
  // it may prepend the notification title (or app name + title) on earlier lines, e.g.:
  //   Odliv iz računa
  //   Odliv 11,27 EUR; Prejemnik: NOEL F.; Namen: ...; Racun: SI56***********8483
  const transactionStartIdx = lines.findIndex(
    (line) =>
      /^(?:Odliv|Priliv|Nakup|Pla[cč]ilo|Dvig|Vra[cč]ilo|Storno|Prejeli\s+ste)\s+[\d+-]/i.test(
        line
      ) || line.includes(";")
  );

  if (transactionStartIdx > 0) {
    if (!title) {
      title = lines.slice(0, transactionStartIdx).join(" ");
    }
    bodyLines = lines.slice(transactionStartIdx);
  }

  return {
    title,
    body: bodyLines.join(" ").trim(),
  };
}

function parseLegacyCardPurchase(
  body: string,
  fallbackDate: Date
): ParsedBankMessage | null {
  // Example: "NAKUP 28.10.2025 17:24, kartica ***1234, znesek 4,50 EUR, MERCATOR."
  const patternCard =
    /NAKUP\s+(\d{2}\.\d{2}\.\d{4})\s+(\d{2}:\d{2}),\s+kartica\s+\*+(\d+),\s+znesek\s+([\d.,]+)\s+(?:EUR|€),\s+([^\.]+)(?:\.|$)/i;
  const match = patternCard.exec(body);
  if (!match) return null;

  const [, dateStr, timeStr, cardSuffix, amountStr, payeeStr] = match;
  const date = parseSlovenianDate(dateStr, timeStr, fallbackDate);
  const amountMiliunits = parseEurAmountToMiliunits(amountStr);
  const payee = payeeStr.trim();

  if (!date || amountMiliunits === null || !payee) return null;

  return {
    date,
    amount: -Math.abs(amountMiliunits),
    payee,
    accountEnvKey: `CARD_${cardSuffix}`,
  };
}

function parseCardPushPurchase(
  body: string,
  title: string,
  fallbackDate: Date
): ParsedBankMessage | null {
  // Examples:
  //   "Nakup 9,99 EUR pri PAYPAL *DISNEYPLUS, 4029357733 NL. Info: +38615834183."
  //   "Dvig 50,00 EUR na BA OTP LJUBLJANA, LJUBLJANA SI. Info: +38615834183."
  //   "Vračilo 9,99 EUR pri PAYPAL *DISNEYPLUS, 4029357733 NL. Info: +38615834183."
  const pattern =
    /^(Nakup|Pla[cč]ilo|Dvig|Vra[cč]ilo|Storno)\s+([+-]?\d[\d.,]*)\s*(?:EUR\b|€)(?:\s+s\s+kartico\s+([^\s,;]+))?\s+(?:pri|na)\s+(.+)$/i;
  const match = pattern.exec(body);
  if (!match) return null;

  const [, action, amountStr, inlineCard, rawMerchantPart] = match;
  const amountMiliunits = parseEurAmountToMiliunits(amountStr);
  if (amountMiliunits === null) return null;

  const isRefund = /^(?:Vra[cč]ilo|Storno)$/i.test(action);

  // Strip trailing bank support footer such as ". Info: +38615834183."
  let cleanedMerchant = rawMerchantPart
    .replace(/\s*Info\s*:.*$/i, "")
    .trim();
  if (
    cleanedMerchant.endsWith(".") &&
    !/\b(?:d\.o\.o|d\.d|s\.p)\.$/i.test(cleanedMerchant)
  ) {
    cleanedMerchant = cleanedMerchant.slice(0, -1).trim();
  }
  if (!cleanedMerchant) return null;

  const commaIdx = cleanedMerchant.indexOf(",");
  let payee: string;
  let notes: string | undefined;
  if (commaIdx !== -1) {
    payee = cleanedMerchant.slice(0, commaIdx).trim();
    const rest = cleanedMerchant.slice(commaIdx + 1).trim();
    notes = rest || undefined;
  } else {
    payee = cleanedMerchant;
  }

  if (!payee) return null;

  // Check if card/IBAN digits appear inline or in the notification title
  let accountEnvKey: string | null = null;
  if (inlineCard) {
    const suffix = extractCardSuffix(inlineCard);
    if (suffix) accountEnvKey = `CARD_${suffix}`;
  }
  if (!accountEnvKey && title) {
    const cardSuffix = extractCardSuffixFromFreeText(title);
    if (cardSuffix) {
      accountEnvKey = `CARD_${cardSuffix}`;
    } else {
      const ibanSuffix = extractIbanSuffix(title);
      if (ibanSuffix) accountEnvKey = `IBAN_${ibanSuffix}`;
    }
  }

  return {
    date: fallbackDate,
    amount: isRefund ? Math.abs(amountMiliunits) : -Math.abs(amountMiliunits),
    payee,
    notes,
    accountEnvKey,
  };
}

function parseSemicolonMessage(
  body: string,
  title: string,
  fallbackDate: Date
): ParsedBankMessage | null {
  const segments = body
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length < 2) return null;

  const firstSegment = segments[0];
  let direction: "expense" | "income" | null = null;
  let hasActionHeader = false;
  let parsedDate: Date | null = null;
  let amountMiliunits: number | null = null;
  let accountEnvKey: string | null = null;
  let payee = "";
  let baseNote = "";
  const extraNotes: string[] = [];

  // New OTP banka app inflow format:
  // "Prejeli ste 2,00 EUR od MARIJA R.; Namen: PRILIV NA RACUN; (Račun SI56***********8483)"
  const receivedHeaderMatch =
    /^Prejeli\s+ste\s+([+-]?\d[\d.,]*)\s*(?:EUR\b|€)(?:\s+od\s+(.+))?$/i.exec(
      firstSegment
    );

  if (receivedHeaderMatch) {
    direction = "income";
    hasActionHeader = true;
    amountMiliunits = parseEurAmountToMiliunits(receivedHeaderMatch[1]);
    if (receivedHeaderMatch[2]) {
      payee = receivedHeaderMatch[2].trim();
    }
  } else if (/^Odliv\b/i.test(firstSegment)) {
    direction = "expense";
    hasActionHeader = true;
  } else if (/^Priliv\b/i.test(firstSegment)) {
    direction = "income";
    hasActionHeader = true;
  } else if (/^(?:Nakup|Pla[cč]ilo|Dvig)\b/i.test(firstSegment)) {
    direction = "expense";
    hasActionHeader = true;
  } else if (/\b(?:Odliv|Nakup|Pla[cč]ilo|Dvig)\b/i.test(title)) {
    direction = "expense";
  } else if (/\bPriliv\b/i.test(title)) {
    direction = "income";
  }

  if (!direction) return null;

  if (hasActionHeader && !receivedHeaderMatch) {
    // New app push format: "Odliv 11,27 EUR" / "Priliv 1.250,00 EUR"
    // Legacy SMS format:   "Odliv 02.11.2025" / "Priliv 02.11.2025"
    const headerAmount = extractEurAmount(firstSegment);
    if (headerAmount !== null) {
      amountMiliunits = headerAmount;
    }

    const headerDateMatch =
      /\b(\d{2}\.\d{2}\.\d{4})(?:\s+(\d{2}:\d{2}))?\b/.exec(firstSegment);
    if (headerDateMatch) {
      parsedDate = parseSlovenianDate(
        headerDateMatch[1],
        headerDateMatch[2],
        fallbackDate
      );
    }
  }

  const fieldSegments = hasActionHeader ? segments.slice(1) : segments;

  for (const segment of fieldSegments) {
    const unwrappedSegment = segment.replace(/^[(\s]+|[).\s]+$/g, "").trim();

    const ibanField =
      /^(?:Iz\s+ra[cč]una|Na\s+ra[cč]un|Ra[cč]un)(?:\s*:\s*|\s+)(.+)$/i.exec(
        unwrappedSegment
      );
    if (ibanField) {
      const suffix = extractIbanSuffix(ibanField[1]);
      if (suffix) {
        accountEnvKey = `IBAN_${suffix}`;
      }
      continue;
    }

    const cardField = /^Kartica(?:\s*:\s*|\s+)(.+)$/i.exec(unwrappedSegment);
    if (cardField) {
      const suffix = extractCardSuffix(cardField[1]);
      if (suffix) {
        accountEnvKey = `CARD_${suffix}`;
      }
      continue;
    }

    const amountField = /^Znesek\s*:\s*(.+)$/i.exec(segment);
    if (amountField) {
      const value = extractEurAmount(amountField[1]);
      if (value !== null) {
        amountMiliunits = value;
      }
      continue;
    }

    const dateField = /^(?:Datum(?:\s+in\s+[cč]as)?)\s*:\s*(.+)$/i.exec(
      segment
    );
    if (dateField) {
      const dm = /(\d{2}\.\d{2}\.\d{4})(?:[,\s]+(\d{2}:\d{2}))?/.exec(
        dateField[1]
      );
      if (dm) {
        parsedDate = parseSlovenianDate(dm[1], dm[2], fallbackDate);
      }
      continue;
    }

    const recipientField =
      /^(?:Prejemnik|Trgovec|Prodajno\s+mesto)\s*:\s*(.+)$/i.exec(segment);
    if (recipientField) {
      if (direction === "expense") {
        payee = recipientField[1].trim();
      }
      continue;
    }

    const payerField = /^Pla[cč]nik\s*:\s*(.+)$/i.exec(segment);
    if (payerField) {
      if (direction === "income") {
        payee = payerField[1].trim();
      }
      continue;
    }

    const purposeField = /^Namen\s*:\s*(.+)$/i.exec(segment);
    if (purposeField) {
      baseNote = purposeField[1].trim();
      continue;
    }

    // Ignore trailing bank signature if it appears as its own segment
    if (/^OTP\s+banka(?:\s+d\.d\.)?$/i.test(segment)) {
      continue;
    }

    extraNotes.push(segment);
  }

  // Fallback for bank fees or notifications without a Prejemnik/Plačnik field
  if (!payee && baseNote) {
    payee = baseNote;
    baseNote = "";
  }

  if (amountMiliunits === null || !accountEnvKey || !payee) {
    return null;
  }

  const extraJoined = extraNotes.join(" | ");
  const combinedNotes = [baseNote, extraJoined].filter(Boolean).join(" — ");

  return {
    date: parsedDate ?? fallbackDate,
    amount:
      direction === "expense"
        ? -Math.abs(amountMiliunits)
        : Math.abs(amountMiliunits),
    payee,
    notes: combinedNotes || undefined,
    accountEnvKey,
  };
}

/**
 * Parses bank SMS and OTP banka (mBank@Net) push notification messages into
 * structured transaction fields.
 */
export function parseBankMessage(
  message: string,
  options: ParseBankMessageOptions = {}
): ParsedBankMessage | null {
  const fallbackDate = options.fallbackDate ?? new Date();
  const { title, body } = normalizeMessageBody(message, options.title);
  if (!body) return null;

  // 1) Legacy/standard card purchase format ("NAKUP ...")
  const legacyCard = parseLegacyCardPurchase(body, fallbackDate);
  if (legacyCard) return legacyCard;

  // 2) New OTP banka card push notification ("Nakup 9,99 EUR pri MERCHANT, LOCATION. Info: ...")
  const cardPush = parseCardPushPurchase(body, title, fallbackDate);
  if (cardPush) return cardPush;

  // 3) Semicolon-delimited account & notification formats (both new push & legacy SMS)
  return parseSemicolonMessage(body, title, fallbackDate);
}

/**
 * Escapes literal control characters (such as newlines from iOS Shortcuts raw
 * JSON templates) that appear inside JSON string literals.
 */
function escapeControlCharsInJsonStrings(raw: string): string {
  let result = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        result += ch;
        escaped = false;
      } else if (ch === "\\") {
        result += ch;
        escaped = true;
      } else if (ch === '"') {
        result += ch;
        inString = false;
      } else if (ch === "\n") {
        result += "\\n";
      } else if (ch === "\r") {
        result += "\\r";
      } else if (ch === "\t") {
        result += "\\t";
      } else {
        result += ch;
      }
    } else {
      if (ch === '"') {
        inString = true;
      }
      result += ch;
    }
  }

  return result;
}

/**
 * Parses a JSON webhook body while gracefully recovering from unescaped
 * newlines/tabs inside string values (common in iOS Shortcuts HTTP templates).
 */
export function parseWebhookJsonBody(rawText: string): unknown {
  if (!rawText) return null;
  try {
    return JSON.parse(rawText);
  } catch {
    try {
      return JSON.parse(escapeControlCharsInJsonStrings(rawText));
    } catch {
      return null;
    }
  }
}
