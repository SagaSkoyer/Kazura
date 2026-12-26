import { useToast } from "@/hooks/use-toast"
import {
  Toast,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from "@/components/ui/toast"
import { Dim } from "@/components/ui/dim"
import { cn } from "@/lib/utils"

export function Toaster() {
  const { toasts, dismiss } = useToast()
  const dimmed = toasts.find((t) => t.dim && t.open)

  return (
    <ToastProvider>
      {/* Under the viewport's z-[100], over everything else. */}
      <Dim
        show={!!dimmed}
        onDismiss={() => dimmed && dismiss(dimmed.id)}
        className="z-[99]"
      />
      {toasts.map(function ({ id, title, description, action, dim, className, ...props }) {
        return (
          <Toast
            key={id}
            className={cn(dim && "flex-col items-start space-x-0 space-y-4 border-0 p-5", className)}
            {...props}
          >
            <div className={cn("grid gap-1", dim && "pr-6")}>
              {title && <ToastTitle>{title}</ToastTitle>}
              {description && (
                <ToastDescription>{description}</ToastDescription>
              )}
            </div>
            {dim ? <div className="flex flex-wrap gap-2">{action}</div> : action}
            <ToastClose className={cn(dim && "opacity-100")} />
          </Toast>
        )
      })}
      <ToastViewport />
    </ToastProvider>
  )
}
