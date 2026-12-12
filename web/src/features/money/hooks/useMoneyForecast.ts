import { useTabsContext } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../../api";

export function useMoneyForecast() {
  const { value } = useTabsContext();
  return useQuery({
    queryKey: ["money", "forecast"],
    queryFn: () => api.moneyForecast(3),
    enabled: value === "overview",
  });
}
