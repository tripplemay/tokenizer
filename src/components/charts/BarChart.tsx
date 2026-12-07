"use client";

import React from "react";
import { SafeApexChart } from "./SafeApexChart";

const BarChart = (props: { chartData: unknown; chartOptions?: Record<string, unknown>; ready?: boolean }) => {
  const { chartData, chartOptions, ready = true } = props;
  return <SafeApexChart type="bar" chartData={chartData} chartOptions={chartOptions} ready={ready} />;
};

export default BarChart;
