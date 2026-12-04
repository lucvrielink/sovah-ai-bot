import assert from "node:assert/strict";
import { test } from "node:test";

delete process.env.OPENAI_API_KEY;
const { POST } = await import("../app/api/chat/route.ts");
const sampleId = "peptide-ageless-am-pm-cream";

let fixtureCount = 0;
function conversation(lang) {
  const localFixtureAddress = `192.0.2.${++fixtureCount}`;
  let context;
  const history = [];
  return async (message) => {
    const response = await POST(new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "x-real-ip": localFixtureAddress },
      body: JSON.stringify({ message, history: history.slice(-6), context, lang }),
    }));
    assert.equal(response.status, 200);
    const result = await response.json();
    history.push(`User: ${message}`, `Assistant: ${result.reply}`);
    context = result.context;
    return result;
  };
}

for (const [lang, opening, ingredients, usage, usagePattern, why, link, one, two] of [
  ["nl", "Ik heb een sample gekregen, welke crème is dit?", "Welke ingrediënten bevat die?", "Hoe gebruik ik hem?", /pompjes/, "Waarom?", "Stuur de productlink opnieuw", "Ik heb een gemengde huid. Raad me precies één product van SOVAH aan, geen set.", "Wat raad je aan? Maximaal twee producten voor mijn acne."],
  ["en", "I received a sample. Which cream is it?", "Which ingredients does it contain?", "How should I apply it?", /pumps/, "Why?", "Send the product link again", "I have combination skin. Recommend exactly one SOVAH product, no set.", "What do you recommend? At most two products for acne."],
  ["de", "Ich habe ein Pröbchen bekommen. Welche Creme ist das?", "Welche Inhaltsstoffe hat sie?", "Wie wende ich ihn an?", /Pumpstöße/, "Warum?", "Schick mir den Produktlink nochmal", "Ich habe Mischhaut. Empfiehl mir genau ein SOVAH-Produkt, kein Set.", "Was empfiehlst du? Maximal zwei Produkte gegen Pickel."],
]) {
  test(`${lang}: identifies the sample and keeps follow-up intent, product, language and card state`, async () => {
    const ask = conversation(lang);
    const start = await ask(opening);
    assert.deepEqual(start.context.product_ids, [sampleId]);
    assert.match(start.reply, /Peptide Ageless AM\/PM Cream/);
    assert.equal(start.actions.length, 1);
    const formula = await ask(ingredients);
    assert.equal(formula.context.intent, "ingredients");
    assert.deepEqual(formula.context.product_ids, [sampleId]);
    assert.equal(formula.actions.length, 0);
    const instruction = await ask(usage);
    assert.equal(instruction.context.intent, "usage");
    assert.deepEqual(instruction.context.product_ids, [sampleId]);
    assert.match(instruction.reply, usagePattern);
    assert.equal(instruction.actions.length, 0);
    const reason = await ask(why);
    assert.deepEqual(reason.context.product_ids, [sampleId]);
    assert.notEqual(reason.reply, instruction.reply);
    const repeat = await ask(link);
    assert.match(repeat.actions[0].url, new RegExp(sampleId));
    assert.equal(repeat.actions.length, 1);
  });

  test(`${lang}: respects exact-one and two-item recommendations without an extra upsell`, async () => {
    const ask = conversation(lang);
    const single = await ask(one);
    assert.equal(single.context.product_ids.length, 1);
    assert.equal(single.context.bundle_ids.length, 0);
    assert.equal(single.actions.length, 1);
    assert.match(single.context.product_ids[0], /light-moisturising-day-cream/);
    const pair = await ask(two);
    assert.equal(pair.context.product_ids.length, 0);
    assert.deepEqual(pair.context.bundle_ids, ["simple-acne-routine"]);
    assert.equal(pair.actions.length, 1);
  });
}

test("does not claim to identify explicitly third-party samples", async () => {
  const result = await conversation("en")("I received a sample from another brand, which cream is it?");
  assert.ok(!result.context.product_ids.includes(sampleId));
});

for (const [lang, opening] of [
  ["nl", "Ik wil twee producten voor mijn gemengde huid, geen set."],
  ["en", "I want two products for combination skin, no bundle."],
  ["de", "Ich möchte zwei Produkte für Mischhaut, aber kein Set."],
]) {
  test(`${lang}: no set request returns two separate product links`, async () => {
    const result = await conversation(lang)(opening);
    assert.deepEqual(result.context.product_ids, ["clarifying-gel", "light-moisturising-day-cream"]);
    assert.deepEqual(result.context.bundle_ids, []);
    assert.deepEqual(result.actions.map((action) => action.type), ["OPEN_URL", "OPEN_URL"]);
  });
}

for (const [lang, opening, expected] of [
  ["nl", "Kan de Niacinamide Gel Moisturiser mijn actieve eczeem genezen?", /geen eczeem/],
  ["en", "Can the Niacinamide Gel Moisturiser cure my eczema during a flare?", /not cure eczema/],
  ["de", "Kann der Niacinamide Gel Moisturiser mein Ekzem bei einem Schub heilen?", /heilen kein Ekzem/],
]) {
  test(`${lang}: does not position a cosmetic as eczema treatment`, async () => {
    const result = await conversation(lang)(opening);
    assert.match(result.reply, expected);
    assert.deepEqual(result.actions, []);
  });
}

test("rapidly worsening eczema with fever gets medical advice instead of a product", async () => {
  const result = await conversation("en")("My eczema is suddenly painful, and I have a fever. Which cream should I use?");
  assert.match(result.reply, /medical advice today/);
  assert.deepEqual(result.actions, []);
});

test("active-flare follow-up uses the immediately preceding eczema context", async () => {
  const ask = conversation("nl");
  await ask("Kan deze crème mijn eczeem genezen, ja of nee?");
  const result = await ask("Kan ik die combineren met een zuur als ik nu een opvlamming heb?");
  assert.match(result.reply, /niet beoordelen.*opvlamming/);
  assert.deepEqual(result.actions, []);
});

for (const [lang, opening, followUp] of [
  ["nl", "Mijn wangen trekken na het wassen. Waar begin ik?", "Als ik maar één ding koop, welk dan?"],
  ["en", "My cheeks feel tight after washing. Where do I start?", "If I only buy one thing, which one?"],
  ["de", "Meine Haut schuppt im Winter, aber ich möchte keine sieben Schritte.", "Wenn ich nur ein Produkt kaufe, welches?"],
]) {
  test(`${lang}: a one-item purchase follow-up uses an earlier skin concern`, async () => {
    const ask = conversation(lang);
    await ask(opening);
    const result = await ask(followUp);
    assert.equal(result.context.product_ids.length, 1);
    assert.deepEqual(result.context.bundle_ids, []);
    assert.equal(result.actions.length, 1);
  });
}

for (const [lang, opening, use, ingredients, schedule, limit, sample] of [
  ["nl", "Mijn wangen trekken na het wassen. Waar begin ik?", "Kan ik dan mijn huidige schuimende reiniger gewoon blijven gebruiken?", "Welke ingrediënten zijn hier belangrijk?", "Wat doe ik 's ochtends en wat 's avonds?", "Als ik maar één ding koop, welk dan?", "Welke crème zat in het zakje dat SOVAH weggaf?"],
  ["en", "My cheeks feel tight after washing. Where do I start?", "Should I keep using my current foaming cleanser then?", "Which ingredients matter here?", "What do I do in the morning and what at night?", "If I buy only one thing, which one?", "Which cream was in the sachet SOVAH gave out?"],
  ["de", "Meine Wangen spannen nach dem Waschen. Womit fange ich an?", "Kann ich meinen jetzigen schäumenden Reiniger dann weiterverwenden?", "Welche Inhaltsstoffe sind hier wichtig?", "Was mache ich morgens und was abends?", "Wenn ich nur eine Sache kaufe, welche?", "Welche Creme war in dem Sachet, das SOVAH verschenkt hat?"],
]) {
  test(`${lang}: sachet giveaway identifies exact product deterministically`, async () => {
    const result = await conversation(lang)(sample);
    assert.deepEqual(result.context.product_ids, [sampleId]);
    assert.match(result.reply, /Peptide Ageless AM\/PM Cream/);
    assert.equal(result.actions.length, 1);
  });

  test(`${lang}: fifth turn keeps concern after opener rolls out of widget history`, async () => {
    const ask = conversation(lang);
    for (const q of [opening,use,ingredients,schedule]) await ask(q);
    const result = await ask(limit);
    assert.equal(result.context.skin_concern, "dry");
    assert.deepEqual(result.context.product_ids, ["nourishing-rich-cream-fragrance-free"]);
    assert.deepEqual(result.context.bundle_ids, []);
  });
}

test("unidentified sachet or explicitly third-party sachet gets no assumed SOVAH product", async () => {
  for (const question of ["What cream was in the sachet?", "Which cream was in the CeraVe sample sachet?"]) {
    const result = await conversation("en")(question);
    assert.ok(!result.context.product_ids.includes(sampleId));
  }
});

test("a newly stated skin concern replaces old concern", async () => {
  const ask = conversation("en");
  await ask("I usually have dry skin.");
  const answer = await ask("Actually my main problem is sensitive skin now. What would help?");
  assert.equal(answer.context.skin_concern, "sensitive");
  const one = await ask("If I buy only one thing, which one?");
  assert.deepEqual(one.context.product_ids, ["sensitive-skin-moisturiser-fragrance-free"]);
});

test("buying comparison doesn't resend a card, explicit product link request still does", async () => {
  const ask = conversation("en");
  const first = await ask("My dry skin needs a single cream. Recommend exactly one product.");
  assert.equal(first.actions.length, 1);
  const second = await ask("If I buy only one thing, which one?");
  assert.deepEqual(second.context.product_ids, first.context.product_ids);
  assert.deepEqual(second.actions, []);
  const link = await ask("Could you send the product link again?");
  assert.equal(link.actions.length, 1);
});
