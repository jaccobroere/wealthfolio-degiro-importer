/**
 * Account select.
 *
 * Renders the destination account dropdown from `ctx.api.accounts.getAll()`.
 * Pure presentational — receives accounts + selected id + onChange.
 */
import { useId, type ReactElement } from 'react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@wealthfolio/ui';
import { Landmark } from 'lucide-react';

export interface AccountOption {
  id: string;
  name: string;
  currency: string;
}

export interface AccountSelectProps {
  accounts: AccountOption[];
  accountId: string | null;
  onChange: (accountId: string) => void;
  /** Accessible label; defaults to the mapping step's "Destination account". */
  label?: string;
  /** Disable changing the selection while a bulk action is in progress. */
  disabled?: boolean;
  /** Test id for the trigger; unique when multiple selects are on screen. */
  triggerTestId?: string;
}

export function AccountSelect({
  accounts,
  accountId,
  onChange,
  label = 'Destination account',
  disabled = false,
  triggerTestId = 'account-select-trigger',
}: AccountSelectProps): ReactElement {
  const selectId = useId();

  if (accounts.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="no-accounts">
        No accounts available. Ensure the addon has the <code>accounts.getAll</code> permission.
      </p>
    );
  }

  return (
    <div className="space-y-2">
      <label className="text-sm font-medium flex items-center gap-1.5" htmlFor={selectId}>
        <Landmark className="h-4 w-4" />
        {label}
      </label>
      <Select
        value={accountId ?? ''}
        onValueChange={(value) => {
          if (value !== null) onChange(value);
        }}
        disabled={disabled}
      >
        <SelectTrigger id={selectId} data-testid={triggerTestId} disabled={disabled}>
          <SelectValue placeholder="Select an account…" />
        </SelectTrigger>
        <SelectContent>
          {accounts.map((a) => (
            <SelectItem key={a.id} value={a.id}>
              {a.name} ({a.currency})
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
