import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import "@/index.css"

import { Dock, Zones } from "./App"

document.documentElement.style.background = "transparent"
document.body.style.background = "transparent"

const zones = new URLSearchParams(window.location.search).get("zones") === "1"

createRoot(document.getElementById("root")!).render(<StrictMode>{zones ? <Zones /> : <Dock />}</StrictMode>)
