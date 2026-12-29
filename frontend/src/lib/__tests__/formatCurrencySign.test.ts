import { formatCurrency } from "../marketConfig";

it("puts the sign before the symbol and none on a value that rounds to zero", () => {
  expect(formatCurrency("us", -363.57)).toBe("-$363.57");
  expect(formatCurrency("us", -0.001)).toBe("$0");
});
