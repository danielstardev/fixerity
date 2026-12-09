/**
 * Card entry for the demo (fake payment gateway).
 *
 * A real integration hands the card to the payment provider's own form and the site only ever sees a token.
 * The demo keeps that shape: what is typed is checked in the browser, a recognised TEST card is turned into
 * the matching test token, and only that token name is sent to the API. Card numbers, expiry dates, security
 * codes and postcodes never leave the page, and anything that is not one of the test cards below is refused,
 * so a real card cannot be saved by mistake.
 */

export type TestFixture = 'ok' | 'decline' | '3ds' | 'timeout' | 'short';

export interface TestCard {
  fixture: TestFixture;
  /** 16 digits, no spaces. The last four match what the fake gateway reports for the saved method. */
  number: string;
  title: string;
  outcome: string;
}

export const TEST_CARDS: TestCard[] = [
  { fixture: 'ok', number: '4242424242424242', title: 'Works', outcome: 'The card hold succeeds and the job is booked.' },
  { fixture: '3ds', number: '4000002500003155', title: 'Needs authentication', outcome: 'The booking waits until you complete a bank check on the proposal.' },
  { fixture: 'decline', number: '4000000000000002', title: 'Declined', outcome: 'The card hold is refused, so nothing is booked.' },
  { fixture: 'short', number: '4000000000005555', title: 'Partly authorized', outcome: 'Only half the amount is held, so the booking does not go through.' },
  { fixture: 'timeout', number: '4000000600009999', title: 'Lost response', outcome: 'The answer from the gateway is lost; the system has to find out what happened.' },
];

export interface CardForm {
  name: string;
  number: string;
  expiry: string;
  cvc: string;
  zip: string;
}
export type CardField = keyof CardForm;

export const EMPTY_CARD: CardForm = { name: '', number: '', expiry: '', cvc: '', zip: '' };

export const digitsOf = (s: string): string => s.replace(/\D/g, '');

/** "4242424242424242" -> "4242 4242 4242 4242" (at most 16 digits). */
export const formatCardNumber = (s: string): string =>
  digitsOf(s)
    .slice(0, 16)
    .replace(/(\d{4})(?=\d)/g, '$1 ');

/** "1230" -> "12/30" (at most four digits). */
export const formatExpiry = (s: string): string => {
  const d = digitsOf(s).slice(0, 4);
  return d.length > 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d;
};

export const luhnValid = (number: string): boolean => {
  if (!/^\d{12,19}$/.test(number)) return false;
  let total = 0;
  let double = false;
  for (let i = number.length - 1; i >= 0; i--) {
    let n = Number(number[i]);
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    total += n;
    double = !double;
  }
  return total % 10 === 0;
};

export const testCardFor = (number: string): TestCard | null => TEST_CARDS.find((c) => c.number === digitsOf(number)) ?? null;

/** A card filled in for the tester: any future date and any three digits are accepted. */
export const sampleFor = (card: TestCard, name: string, now: Date): CardForm => ({
  name,
  number: formatCardNumber(card.number),
  expiry: `12/${String((now.getFullYear() + 3) % 100).padStart(2, '0')}`,
  cvc: '123',
  zip: '98101',
});

export type CardCheck = { ok: true; fixture: TestFixture; last4: string } | { ok: false; errors: Partial<Record<CardField, string>> };

/** Checks the whole form. Nothing here talks to a server. */
export function checkCard(f: CardForm, now: Date): CardCheck {
  const errors: Partial<Record<CardField, string>> = {};
  if (f.name.trim().length < 2) errors.name = 'Enter the name on the card.';

  const number = digitsOf(f.number);
  const card = testCardFor(number);
  if (number.length === 0) errors.number = 'Enter the card number.';
  else if (number.length < 16) errors.number = 'The card number needs 16 digits.';
  else if (!luhnValid(number)) errors.number = 'That card number is not valid. Check the digits.';
  else if (!card) errors.number = 'This demo only accepts the test cards listed on this page. Never enter a real card here.';

  const m = /^(\d{2})\/(\d{2})$/.exec(f.expiry.trim());
  if (!m) errors.expiry = 'Enter the expiry date as MM/YY.';
  else {
    const month = Number(m[1]);
    const year = 2000 + Number(m[2]);
    if (month < 1 || month > 12) errors.expiry = 'The month must be between 01 and 12.';
    else if (year < now.getFullYear() || (year === now.getFullYear() && month < now.getMonth() + 1)) errors.expiry = 'This card has expired.';
  }

  if (!/^\d{3,4}$/.test(f.cvc.trim())) errors.cvc = 'Enter the 3-digit security code.';
  if (!/^\d{5}$/.test(f.zip.trim())) errors.zip = 'Enter a 5-digit ZIP code.';

  if (Object.keys(errors).length > 0 || !card) return { ok: false, errors };
  return { ok: true, fixture: card.fixture, last4: number.slice(-4) };
}
