import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parseBankMessage,
  parseWebhookJsonBody,
} from "./bank-message-parser";

describe("parseBankMessage", () => {
  const fallbackDate = new Date("2026-11-23T13:56:00.000Z");

  it("parses the new OTP banka app outflow push notification", () => {
    const result = parseBankMessage(
      "Odliv 11,27 EUR; Prejemnik: NOEL F.; Namen: aleks ales darilo; Racun: SI56***********8483",
      { fallbackDate }
    );

    assert.ok(result);
    assert.equal(result.amount, -11270);
    assert.equal(result.payee, "NOEL F.");
    assert.equal(result.notes, "aleks ales darilo");
    assert.equal(result.accountEnvKey, "IBAN_8483");
    assert.equal(result.date.getTime(), fallbackDate.getTime());
  });

  it("parses new push notification when notification title is prepended on an earlier line", () => {
    const result = parseBankMessage(
      "Odliv iz računa\nOdliv 11,27 EUR; Prejemnik: NOEL F.; Namen: aleks ales darilo; Racun: SI56***********8483",
      { fallbackDate }
    );

    assert.ok(result);
    assert.equal(result.amount, -11270);
    assert.equal(result.payee, "NOEL F.");
    assert.equal(result.notes, "aleks ales darilo");
    assert.equal(result.accountEnvKey, "IBAN_8483");
  });

  it("parses new OTP banka app inflow push notification (Prejeli ste ...)", () => {
    const result = parseBankMessage(
      "Prejeli ste 2,00 EUR od MARIJA R.; Namen: PRILIV NA RACUN; (Račun SI56***********8483)",
      { fallbackDate }
    );

    assert.ok(result);
    assert.equal(result.amount, 2000);
    assert.equal(result.payee, "MARIJA R.");
    assert.equal(result.notes, "PRILIV NA RACUN");
    assert.equal(result.accountEnvKey, "IBAN_8483");
    assert.equal(result.date.getTime(), fallbackDate.getTime());
  });

  it("parses EVA K. inflow and NEJC H. outflow notifications including NFD Unicode and NBSP", () => {
    // NFD decomposed "Račun" ("Rac\u030Cun") + non-breaking spaces + trailing period
    const inflow = parseBankMessage(
      "Prejeli ste 200,00\u00A0EUR od EVA K.; Namen: PRILIV NA RACUN; (Rac\u030Cun\u00A0SI56***********8483).",
      { fallbackDate }
    );

    assert.ok(inflow);
    assert.equal(inflow.amount, 200000);
    assert.equal(inflow.payee, "EVA K.");
    assert.equal(inflow.notes, "PRILIV NA RACUN");
    assert.equal(inflow.accountEnvKey, "IBAN_8483");

    const outflow = parseBankMessage(
      "Odliv 20,00 EUR; Prejemnik: NEJC H.; Namen: za penzijo za milana; Racun: SI56***********8483",
      { fallbackDate }
    );

    assert.ok(outflow);
    assert.equal(outflow.amount, -20000);
    assert.equal(outflow.payee, "NEJC H.");
    assert.equal(outflow.notes, "za penzijo za milana");
    assert.equal(outflow.accountEnvKey, "IBAN_8483");
  });

  it("parses new inflow push notification with prepended title and without Namen", () => {
    const result = parseBankMessage(
      "Priliv na račun\nPrejeli ste 1.250,50 EUR od PODJETJE D.O.O.; (Račun SI56***********8483)",
      { fallbackDate }
    );

    assert.ok(result);
    assert.equal(result.amount, 1250500);
    assert.equal(result.payee, "PODJETJE D.O.O.");
    assert.equal(result.notes, undefined);
    assert.equal(result.accountEnvKey, "IBAN_8483");
  });

  it("parses new push notification for inflow (Priliv) with thousands separator and diacritics", () => {
    const result = parseBankMessage(
      "Priliv na račun\nPriliv 1.250,50 EUR; Plačnik: PODJETJE D.O.O.; Namen: Plača november; Račun: SI56***********8483",
      { fallbackDate }
    );

    assert.ok(result);
    assert.equal(result.amount, 1250500);
    assert.equal(result.payee, "PODJETJE D.O.O.");
    assert.equal(result.notes, "Plača november");
    assert.equal(result.accountEnvKey, "IBAN_8483");
    assert.equal(result.date.getTime(), fallbackDate.getTime());
  });

  it("parses new push notification without Namen field", () => {
    const result = parseBankMessage(
      "Odliv 25,00 EUR; Prejemnik: PETROL D.D.; Racun: SI56***********8483",
      { fallbackDate }
    );

    assert.ok(result);
    assert.equal(result.amount, -25000);
    assert.equal(result.payee, "PETROL D.D.");
    assert.equal(result.notes, undefined);
    assert.equal(result.accountEnvKey, "IBAN_8483");
  });

  it("falls back to Namen as payee when Prejemnik is omitted (e.g. bank fees)", () => {
    const result = parseBankMessage(
      "Odliv 2,50 EUR; Namen: Nadomestilo za vodenje računa; Racun: SI56***********8483",
      { fallbackDate }
    );

    assert.ok(result);
    assert.equal(result.amount, -2500);
    assert.equal(result.payee, "Nadomestilo za vodenje računa");
    assert.equal(result.notes, undefined);
    assert.equal(result.accountEnvKey, "IBAN_8483");
  });

  it("parses new OTP banka card push notification (Nakup ... pri ... Info: ...)", () => {
    const result = parseBankMessage(
      "Nakup 9,99 EUR pri PAYPAL *DISNEYPLUS, 4029357733 NL. Info: +38615834183.",
      { fallbackDate }
    );

    assert.ok(result);
    assert.equal(result.amount, -9990);
    assert.equal(result.payee, "PAYPAL *DISNEYPLUS");
    assert.equal(result.notes, "4029357733 NL");
    assert.equal(result.accountEnvKey, null);
    assert.equal(result.date.getTime(), fallbackDate.getTime());

    const tusBodyOnly = parseBankMessage(
      "Nakup 1,84 EUR pri SM M. SOBOTA LEDAVA, MURSKA SOBOTA SI. Info: +38615834183.",
      { fallbackDate }
    );
    assert.ok(tusBodyOnly);
    assert.equal(tusBodyOnly.amount, -1840);
    assert.equal(tusBodyOnly.payee, "SM M. SOBOTA LEDAVA");
    assert.equal(tusBodyOnly.notes, "MURSKA SOBOTA SI");
    assert.equal(tusBodyOnly.accountEnvKey, null);

    const tusWithTitle = parseBankMessage(
      "Nakup 1,84 EUR pri SM M. SOBOTA LEDAVA, MURSKA SOBOTA SI. Info: +38615834183.",
      { title: "Nakup s kartico ***5841", fallbackDate }
    );
    assert.ok(tusWithTitle);
    assert.equal(tusWithTitle.amount, -1840);
    assert.equal(tusWithTitle.payee, "SM M. SOBOTA LEDAVA");
    assert.equal(tusWithTitle.notes, "MURSKA SOBOTA SI");
    assert.equal(tusWithTitle.accountEnvKey, "CARD_5841");
  });

  it("parses card push notification with D.O.O. merchant, refunds, and card digits in title", () => {
    const pos = parseBankMessage(
      "Nakup 44,90 EUR pri CF FITNESS D.O.O., MARIBOR SI. Info: +38615834183.",
      { title: "Kartica ***1234", fallbackDate }
    );

    assert.ok(pos);
    assert.equal(pos.amount, -44900);
    assert.equal(pos.payee, "CF FITNESS D.O.O.");
    assert.equal(pos.notes, "MARIBOR SI");
    assert.equal(pos.accountEnvKey, "CARD_1234");

    const refund = parseBankMessage(
      "Vračilo 9,99 EUR pri PAYPAL *DISNEYPLUS, 4029357733 NL. Info: +38615834183.",
      { fallbackDate }
    );

    assert.ok(refund);
    assert.equal(refund.amount, 9990);
    assert.equal(refund.payee, "PAYPAL *DISNEYPLUS");
    assert.equal(refund.notes, "4029357733 NL");
    assert.equal(refund.accountEnvKey, null);

    // Declined purchase must not be parsed as a transaction
    assert.equal(
      parseBankMessage(
        "Zavrnjen nakup 9,99 EUR pri PAYPAL *DISNEYPLUS, 4029357733 NL. Info: +38615834183."
      ),
      null
    );
  });

  it("parses semicolon-style card purchase notification", () => {
    const result = parseBankMessage(
      "Nakup 4,50 EUR; Trgovec: MERCATOR; Kartica: ***1234",
      { fallbackDate }
    );

    assert.ok(result);
    assert.equal(result.amount, -4500);
    assert.equal(result.payee, "MERCATOR");
    assert.equal(result.accountEnvKey, "CARD_1234");
  });

  it("keeps supporting legacy SMS card purchase (NAKUP)", () => {
    const result = parseBankMessage(
      "NAKUP 28.10.2025 17:24, kartica ***1234, znesek 4,50 EUR, MERCATOR.",
      { fallbackDate }
    );

    assert.ok(result);
    assert.equal(result.amount, -4500);
    assert.equal(result.payee, "MERCATOR");
    assert.equal(result.accountEnvKey, "CARD_1234");
    // 17:24 in Ljubljana on 28.10.2025 (CET, UTC+1)
    assert.equal(result.date.toISOString(), "2025-10-28T16:24:00.000Z");
  });

  it("interprets bank times as Ljubljana time regardless of server TZ", () => {
    // Late-evening purchase must stay on the same calendar day (CET, UTC+1)
    const winter = parseBankMessage(
      "NAKUP 28.10.2025 23:40, kartica ***1234, znesek 4,50 EUR, MERCATOR.",
      { fallbackDate }
    );
    assert.ok(winter);
    assert.equal(winter.date.toISOString(), "2025-10-28T22:40:00.000Z");

    // Summer time (CEST, UTC+2)
    const summer = parseBankMessage(
      "NAKUP 15.07.2025 23:40, kartica ***1234, znesek 4,50 EUR, MERCATOR.",
      { fallbackDate }
    );
    assert.ok(summer);
    assert.equal(summer.date.toISOString(), "2025-07-15T21:40:00.000Z");
  });

  it("keeps supporting legacy SMS outflow (Odliv) with extra segments", () => {
    const result = parseBankMessage(
      "Odliv 02.11.2025; Iz racuna: SI56***********9148; Prejemnik: SOMEONE; Namen: text; Ref 123; Znesek: 0,01 EUR OTP banka d.d.",
      { fallbackDate }
    );

    assert.ok(result);
    assert.equal(result.amount, -10);
    assert.equal(result.payee, "SOMEONE");
    assert.equal(result.notes, "text — Ref 123");
    assert.equal(result.accountEnvKey, "IBAN_9148");
    // Date-only: midnight in Ljubljana on 02.11.2025 (CET, UTC+1)
    assert.equal(result.date.toISOString(), "2025-11-01T23:00:00.000Z");
  });

  it("keeps supporting legacy SMS inflow (Priliv)", () => {
    const result = parseBankMessage(
      "Priliv 02.11.2025; Racun: SI56***********9148; Placnik: SOMEONE; Namen: refund; Znesek: 12,34 EUR OTP banka d.d.",
      { fallbackDate }
    );

    assert.ok(result);
    assert.equal(result.amount, 12340);
    assert.equal(result.payee, "SOMEONE");
    assert.equal(result.notes, "refund");
    assert.equal(result.accountEnvKey, "IBAN_9148");
  });

  it("rejects non-transaction bank notifications", () => {
    assert.equal(parseBankMessage("Potrdite prijavo v mBank@Net"), null);
    assert.equal(parseBankMessage("Novo sporočilo v nabiralniku"), null);
    assert.equal(parseBankMessage("   "), null);
  });
});

describe("parseWebhookJsonBody", () => {
  it("parses standard JSON", () => {
    const parsed = parseWebhookJsonBody(
      JSON.stringify({ message: "hello", secret: "s" })
    ) as { message: string; secret: string };
    assert.equal(parsed.message, "hello");
    assert.equal(parsed.secret, "s");
  });

  it("recovers when iOS Shortcuts embeds a raw newline inside a JSON string", () => {
    const raw =
      '{ "message": "Odliv iz računa\nOdliv 11,27 EUR; Prejemnik: NOEL F.; Namen: aleks ales darilo; Racun: SI56***********8483", "sender": "mBank@Net", "secret": "abc" }';
    const parsed = parseWebhookJsonBody(raw) as {
      message: string;
      sender: string;
      secret: string;
    };

    assert.ok(parsed);
    assert.equal(
      parsed.message,
      "Odliv iz računa\nOdliv 11,27 EUR; Prejemnik: NOEL F.; Namen: aleks ales darilo; Racun: SI56***********8483"
    );
    assert.equal(parsed.sender, "mBank@Net");
    assert.equal(parsed.secret, "abc");
  });
});
