import { z } from "zod";

/**
 * A secret that goes into one header value: printable ASCII with no space at either end. Anything else makes the
 * platform's own error quote the value.
 */
export const headerKey = z
  .string()
  .max(512)
  .regex(/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/);
