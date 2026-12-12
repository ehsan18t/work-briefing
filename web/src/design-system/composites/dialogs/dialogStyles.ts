export const dialogStyles = {
  content: "tw:bg-canvas",
  header: "tw:items-start tw:gap-3 tw:bg-canvas tw:px-gutter tw:pt-safe-top",
  title: "tw:min-w-0 tw:self-center tw:wrap-anywhere tw:text-xl tw:leading-normal tw:font-heading tw:tracking-tight",
  body: "tw:px-gutter tw:pb-bottom tw:wrap-anywhere",
};

export const sheetStyles = {
  ...dialogStyles,
  content: `${dialogStyles.content} tw:h-auto tw:rounded-t-xl`,
};
