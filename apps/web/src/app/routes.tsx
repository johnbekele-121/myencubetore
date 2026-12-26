import { lazy, Suspense } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { EmptyState, Spinner } from "@mye/ui";
import { Shell } from "./Shell";

// One default export per feature; screen workers edit only their own features/<x>/**.
const Workspace = lazy(() => import("../features/workspace"));
const Brief = lazy(() => import("../features/intake"));
const Desk = lazy(() => import("../features/desk"));
const Report = lazy(() => import("../features/report"));
const Versions = lazy(() => import("../features/versions"));
const Qa = lazy(() => import("../features/qa"));
const Prototype = lazy(() => import("../features/stages/Prototype"));
const Plan = lazy(() => import("../features/stages/Plan"));
const Launch = lazy(() => import("../features/stages/Launch"));
const Settings = lazy(() => import("../features/settings"));
const Profile = lazy(() => import("../features/profile"));

const Loading = () => (
  <div className="page-loading">
    <Spinner label="Loading page" />
  </div>
);

/** Routes: / · /ideas/:ideaId/{brief,desk,report,versions,qa,prototype,plan,launch} · /profile · /settings */
export function AppRoutes() {
  return (
    <Suspense fallback={<Loading />}>
      <Routes>
        <Route element={<Shell />}>
          <Route index element={<Workspace />} />
          <Route path="ideas/:ideaId">
            <Route index element={<Navigate to="desk" replace />} />
            <Route path="brief" element={<Brief />} />
            <Route path="desk" element={<Desk />} />
            <Route path="report" element={<Report />} />
            <Route path="versions" element={<Versions />} />
            <Route path="qa" element={<Qa />} />
            <Route path="prototype" element={<Prototype />} />
            <Route path="plan" element={<Plan />} />
            <Route path="launch" element={<Launch />} />
          </Route>
          <Route path="profile" element={<Profile />} />
          <Route path="settings" element={<Settings />} />
          <Route path="*" element={<EmptyState title="Page not found" description="Use the navigation to pick a screen." />} />
        </Route>
      </Routes>
    </Suspense>
  );
}
