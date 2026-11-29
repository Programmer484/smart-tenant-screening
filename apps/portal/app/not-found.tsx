import Link from "next/link";
import { button, EmptyState, Page } from "./ui";

export default function NotFound() {
  return (
    <Page narrow>
      <EmptyState
        title="We couldn't find that page"
        body="It may have been deleted, or you might not have access to it."
        action={<Link href="/" className={button.primary}>Go home</Link>}
      />
    </Page>
  );
}
