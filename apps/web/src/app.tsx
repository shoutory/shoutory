import { createBrowserRouter, RouterProvider } from "react-router";
import { routes } from "./routes";
import { clearStaleChunkFlag, reloadOnStaleChunk } from "./stale-chunk";
import { ToastRegion } from "./ui/toast";

const router = createBrowserRouter(routes);
reloadOnStaleChunk(() => window.location.reload());
// A first load that ends with no error shows the chunks are reachable, so a later release may reload once more.
router.subscribe((state) => {
  if (state.initialized && !state.errors) clearStaleChunkFlag();
});

export function App() {
  return (
    <>
      <RouterProvider router={router} />
      <ToastRegion />
    </>
  );
}
