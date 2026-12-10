import { Button, Sidebar, Text } from "@cloudflare/kumo"
import { DatabaseIcon, MoonIcon, QueueIcon, StackIcon, SunIcon } from "@phosphor-icons/react"
import { Link, Outlet, useLocation, useNavigate } from "react-router"
import { useTheme } from "../lib/theme.ts"

const Wordmark = () => (
  <Link to="/" className="flex items-center gap-2 px-1 py-1 no-underline">
    <span
      aria-hidden
      className="inline-block size-5 rounded-sm bg-[#f6821f]"
      style={{ clipPath: "polygon(0 35%, 100% 35%, 100% 100%, 0 100%)" }}
    />
    <Text variant="heading" as="span">
      kvwn
    </Text>
  </Link>
)

export const Shell = () => {
  const [theme, toggleTheme] = useTheme()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const onFleet = pathname === "/" || pathname.startsWith("/workers")
  return (
    <Sidebar.Provider defaultOpen collapsible="icon" className="min-h-full">
      <Sidebar>
        <Sidebar.Header>
          <Wordmark />
        </Sidebar.Header>
        <Sidebar.Content>
          <Sidebar.Group>
            <Sidebar.GroupLabel>Compute</Sidebar.GroupLabel>
            <Sidebar.Menu>
              <Sidebar.MenuButton
                icon={StackIcon}
                active={onFleet}
                tooltip="Fleet"
                onClick={() => navigate("/")}
              >
                Fleet
              </Sidebar.MenuButton>
            </Sidebar.Menu>
          </Sidebar.Group>
          <Sidebar.Group>
            <Sidebar.GroupLabel>Storage &amp; messaging</Sidebar.GroupLabel>
            <Sidebar.Menu>
              <Sidebar.MenuButton
                icon={QueueIcon}
                active={pathname.startsWith("/queues")}
                tooltip="Queues"
                onClick={() => navigate("/queues")}
              >
                Queues
              </Sidebar.MenuButton>
              <Sidebar.MenuButton
                icon={DatabaseIcon}
                active={pathname.startsWith("/d1")}
                tooltip="D1"
                onClick={() => navigate("/d1")}
              >
                D1
              </Sidebar.MenuButton>
            </Sidebar.Menu>
          </Sidebar.Group>
        </Sidebar.Content>
        <Sidebar.Footer>
          <Sidebar.Trigger />
        </Sidebar.Footer>
      </Sidebar>
      <main className="flex min-h-full min-w-0 flex-1 flex-col bg-kumo-recessed">
        <header className="flex h-12 items-center justify-between border-b border-kumo-hairline bg-kumo-base px-4">
          <Text variant="secondary" size="sm">
            Cloudflare Workers, Queues and D1
          </Text>
          <Button
            variant="ghost"
            shape="square"
            size="sm"
            aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            icon={theme === "dark" ? <SunIcon /> : <MoonIcon />}
            onClick={toggleTheme}
          />
        </header>
        <div className="mx-auto w-full max-w-7xl flex-1 px-6 py-6">
          <Outlet />
        </div>
      </main>
    </Sidebar.Provider>
  )
}
