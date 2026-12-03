// Calendar days a year ahead of today, so a test that needs a future time never expires: the New York clock change
// in March (second Sunday) and November (first Sunday), and a plain summer day.
const YEAR = new Date().getUTCFullYear() + 1;

const pad = (n: number) => String(n).padStart(2, "0");
const sundayOn = (month: number, from: number) => {
  const first = new Date(Date.UTC(YEAR, month - 1, from)).getUTCDay();
  return from + ((7 - first) % 7);
};
const springDay = sundayOn(3, 8);
const autumnDay = sundayOn(11, 1);

export const ahead = {
  year: YEAR,
  gap: `${YEAR}-03-${pad(springDay)}T02:30`,
  gapNextValid: `${YEAR}-03-${pad(springDay)}T03:00`,
  fold: `${YEAR}-11-${pad(autumnDay)}T01:30`,
  foldEarlierUtc: `${YEAR}-11-${pad(autumnDay)}T05:30:00.000Z`,
  foldLaterUtc: `${YEAR}-11-${pad(autumnDay)}T06:30:00.000Z`,
  summer: `${YEAR}-06-01T09:00`,
  summerNewYorkUtc: `${YEAR}-06-01T13:00:00.000Z`,
  summerCairoUtc: `${YEAR}-06-01T06:00:00.000Z`,
};
