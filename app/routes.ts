import { flatRoutes } from "@react-router/fs-routes";
import type { RouteConfig } from "@react-router/dev/routes";

// Keeps the file-based route convention (app/routes/*), so route modules map to
// URLs the same way Remix's flat routes did.
export default flatRoutes() satisfies RouteConfig;
