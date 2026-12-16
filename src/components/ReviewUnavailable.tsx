export function ReviewUnavailable({ checked, onChange, disabled }: {
    checked: boolean; onChange: (value: boolean) => void; disabled: boolean;
}) {
    return (
        <label className="flex items-start gap-2 mb-3 text-sm text-gray-800">
            <input type="checkbox" className="mt-1" checked={checked} disabled={disabled}
                onChange={event => onChange(event.target.checked)} />
            <span>Review contacts marked unavailable in the last 24 hours
                <span className="block text-xs text-gray-600">
                    You can skip them before saving. Contacts with a newer interaction stay included.
                </span>
            </span>
        </label>
    );
}
