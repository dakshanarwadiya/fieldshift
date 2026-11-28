"""Fictional fixtures for a shared demo dispatch office."""

from typing import Literal, get_args

Technician = Literal["Mira Shah", "Arjun Kale", "Leena Patil"]
TECHNICIANS = list(get_args(Technician))

WORK_ORDERS = [
    ("WO-1042", "Inspect dock sensor", "Riverside Distribution Hub", "Hadapsar, Pune",
     "Dock sensor DS-04", "high", "Mira Shah",
     "Loading bay 4 reported intermittent readings. Confirm the sensor alignment and record what you find."),
    ("WO-1043", "Replace filter cartridge", "Eastgate Workshop", "Kharadi, Pune",
     "Air handler AH-12", "normal", "Mira Shah",
     "Replace the intake filter during the planned maintenance window and record the cartridge reference."),
    ("WO-1044", "Check scanner connection", "Northline Depot", "Bhosari, Pune",
     "Barcode scanner SC-08", "normal", "Arjun Kale",
     "The receiving desk reported dropped scans. Check the connection and run a test scan."),
    ("WO-1045", "Service label printer", "Parkside Fulfilment Centre", "Wagholi, Pune",
     "Label printer LP-02", "low", "Mira Shah",
     "Clean the print head and record whether the sample label is legible."),
    ("WO-1046", "Inspect storage monitor", "Orchard Parts Store", "Hingna, Nagpur",
     "Storage monitor TM-03", "high", "Leena Patil",
     "Compare the monitor with the reference reading and describe any discrepancy."),
    ("WO-1047", "Test inventory tablet", "Central Service Yard", "Butibori, Nagpur",
     "Rugged tablet TB-06", "low", "Arjun Kale",
     "Check the charging cradle and confirm that the tablet opens its inventory checklist."),
]
