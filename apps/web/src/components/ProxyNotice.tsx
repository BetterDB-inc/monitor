import { Alert, AlertDescription, AlertTitle } from './ui/alert';

/** Says what a page can't show because the connection goes through valkey-proxy. */
export function ProxyNotice({ children }: { children: string }) {
  return (
    <Alert>
      <AlertTitle>Connected through valkey-proxy</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}
