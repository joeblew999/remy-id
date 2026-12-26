import "../../../ui/shell.css";
import { RemyApp } from "../../../ui/RemyApp";
import { rpc } from "../rpc";

export default function HomePage() {
  const initialError =
    typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("error") : null;
  return <RemyApp rpc={rpc} initialError={initialError} />;
}
