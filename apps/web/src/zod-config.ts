import { z } from "zod/v4";

// The page's content security policy forbids eval. Zod probes for it with `Function("")` when it builds an object
// schema, which the policy refuses and reports even though the probe catches it. The build resolves `zod` to this
// module, so the setting is made before any module that imports zod can build a schema, whatever chunk it lands in.
z.config({ jitless: true });

export * from "zod/v4";
