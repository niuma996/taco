import type { MessageQuoteInput } from "@taco-ai/protocol";
import { X } from "lucide-react";
import { useT } from "../../i18n/useI18n";

export interface QuoteBarProps {
    quotes: readonly MessageQuoteInput[];
    disabled?: boolean;
    onRemove?: (index: number) => void;
}

export function QuoteBar({ quotes, disabled, onRemove }: QuoteBarProps) {
    const { t } = useT();
    if (quotes.length === 0) return null;

    return (
        <div className="quote-bar">
            {quotes.map((q, i) => (
                <div key={`${q.messageId ?? "quote"}-${i}`} className="quote-bar__item">
                    <div className="quote-bar__body">
                        <div className="quote-bar__label">
                            {q.role ? t(`message.quote.${q.role}`) : t("message.quote.text")}
                        </div>
                        <div className="quote-bar__text">{q.text.replace(/\s+/g, " ").trim()}</div>
                    </div>
                    {onRemove && (
                        <button
                            type="button"
                            className="quote-bar__remove"
                            aria-label={t("message.removeQuote")}
                            title={t("message.removeQuote")}
                            disabled={disabled}
                            onClick={() => onRemove(i)}
                        >
                            <X size={12} aria-hidden="true" />
                        </button>
                    )}
                </div>
            ))}
        </div>
    );
}
