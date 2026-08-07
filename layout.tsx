import type { Metadata } from "next";
import { headers } from "next/headers";
import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const incoming = await headers();
  const host = incoming.get("x-forwarded-host") || incoming.get("host") || "localhost:7373";
  const protocol = incoming.get("x-forwarded-proto") || (host.startsWith("localhost") ? "http" : "https");
  const metadataBase = new URL(`${protocol}://${host}`);
  const title = "Bookshelf-arr — Audiobook Finder";
  const description = "Self-hosted audiobook discovery, quality matching, debrid or qBittorrent downloads, Discord requests, and library organization.";
  return {
    metadataBase,
    title,
    description,
    applicationName: "Bookshelf-arr",
    openGraph: { title, description, type: "website", images: [{ url: "/og.png", width: 1731, height: 909, alt: "Bookshelf-arr audiobook finder" }] },
    twitter: { card: "summary_large_image", title, description, images: ["/og.png"] },
  };
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
