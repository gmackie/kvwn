import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { BrowserRouter, Route, Routes } from "react-router"
import { Shell } from "./components/Shell.tsx"
import { D1Page } from "./routes/D1.tsx"
import { FleetPage } from "./routes/Fleet.tsx"
import { QueuesPage } from "./routes/Queues.tsx"
import { WorkerPage } from "./routes/Worker.tsx"

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: false },
  },
})

export const App = () => (
  <QueryClientProvider client={queryClient}>
    <BrowserRouter>
      <Routes>
        <Route element={<Shell />}>
          <Route index element={<FleetPage />} />
          <Route path="workers/:name/:tab?" element={<WorkerPage />} />
          <Route path="queues" element={<QueuesPage />} />
          <Route path="d1" element={<D1Page />} />
        </Route>
      </Routes>
    </BrowserRouter>
  </QueryClientProvider>
)
